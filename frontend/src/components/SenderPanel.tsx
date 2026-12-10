import { useEffect, useMemo, useRef, useState } from "react";
import { SessionState } from "../lib/session";
import { FileDropzone } from "./FileDropzone";
import { InviteLink } from "./InviteLink";
import { TransferProgressView } from "./TransferProgress";
import { ConnectionBadge } from "./ConnectionBadge";
import { SafetyCode } from "./SafetyCode";
import { PassphraseInput } from "./PassphraseInput";
import { formatBytes, formatEta } from "../lib/format";
import { textToFile, LARGE_FILE_WARN_BYTES } from "../lib/download";
import { STORE_TTL_SECONDS } from "../lib/config";
import { Archive } from "@phosphor-icons/react/Archive";
import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Files } from "@phosphor-icons/react/Files";
import { Lightning } from "@phosphor-icons/react/Lightning";
import { LockKey } from "@phosphor-icons/react/LockKey";
import { NotePencil } from "@phosphor-icons/react/NotePencil";
import { Paperclip } from "@phosphor-icons/react/Paperclip";
import { Warning } from "@phosphor-icons/react/Warning";
import { AppIcon } from "./AppIcon";

interface Props {
  state: SessionState | null;
  onStart: (
    files: File[],
    passphrase?: string,
    ttlSeconds?: number,
    mode?: "live" | "store",
    burn?: boolean,
  ) => void;
  onCancel: () => void;
  onReset: () => void;
  /** Store mode: delete the uploaded copy from the server right away. */
  onDeleteStored?: () => void | Promise<void>;
  /** Pre-filled text (e.g. from the OS share sheet). Opens the Text tab. */
  initialText?: string | null;
  /** Pre-filled files (e.g. shared into the app). Opens the Files tab. */
  initialFiles?: File[] | null;
}

/**
 * Invite expiry options. A shorter window is safer (less time for a leaked
 * link to be abused); a longer one is more convenient when the recipient may
 * be slow to open it. 10 minutes is a sensible default balance.
 */
const EXPIRY_OPTIONS: { label: string; seconds: number }[] = [
  { label: "5 minutes", seconds: 5 * 60 },
  { label: "10 minutes (recommended)", seconds: 10 * 60 },
  { label: "30 minutes", seconds: 30 * 60 },
  { label: "1 hour", seconds: 60 * 60 },
  { label: "12 hours", seconds: 12 * 60 * 60 },
  { label: "24 hours", seconds: 24 * 60 * 60 },
];
const DEFAULT_EXPIRY_SECONDS = 10 * 60;
const STORE_TTL_HOURS = Math.round(STORE_TTL_SECONDS / 3600);
const ESTIMATED_UPLOAD_BYTES_PER_SECOND = 1_250_000; // 10 Mbps

type Mode = "files" | "text";

/** What the sender is sending, captured when the invite is created. */
interface SendSummary {
  /** "2 files", "report.pdf", "A text message"… */
  label: string;
  /** Used in headings: "2 files", "your file", "your message". */
  noun: string;
  totalBytes: number;
  names: string[];
}

const PASSPHRASE_WORDS = [
  "anchor",
  "bright",
  "copper",
  "delta",
  "ember",
  "forest",
  "glide",
  "harbor",
  "ivory",
  "juno",
  "kernel",
  "lunar",
  "mesa",
  "nova",
  "orbit",
  "prairie",
  "quartz",
  "river",
  "summit",
  "tango",
  "umber",
  "velvet",
  "willow",
  "zenith",
];

/** The "send" flow: pick files/text -> create invite -> wait -> transfer. */
export function SenderPanel({
  state,
  onStart,
  onCancel,
  onReset,
  onDeleteStored,
  initialText,
  initialFiles,
}: Props) {
  const [mode, setMode] = useState<Mode>(initialText ? "text" : "files");
  const [files, setFiles] = useState<File[]>(initialFiles ?? []);
  const [text, setText] = useState(initialText ?? "");
  const [usePassphrase, setUsePassphrase] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [expirySeconds, setExpirySeconds] = useState(DEFAULT_EXPIRY_SECONDS);
  const [deliveryMode, setDeliveryMode] = useState<"live" | "store">("live");
  const [burnAfter, setBurnAfter] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [fileNote, setFileNote] = useState("");
  const [summary, setSummary] = useState<SendSummary | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  // When content is shared into the app after mount, drop it into the right tab.
  useEffect(() => {
    if (initialText && initialText.length > 0) {
      setMode("text");
      setText(initialText);
    }
  }, [initialText]);

  useEffect(() => {
    if (initialFiles && initialFiles.length > 0) {
      setMode("files");
      setFiles((prev) => {
        const seen = new Set(prev.map((f) => `${f.name}:${f.size}`));
        const merged = [...prev];
        for (const f of initialFiles) {
          const key = `${f.name}:${f.size}`;
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(f);
          }
        }
        return merged;
      });
    }
  }, [initialFiles]);

  const phase = state?.phase ?? "idle";
  const started = phase !== "idle" && state?.role === "initiator";

  const statusText = useMemo(() => senderStatus(phase), [phase]);
  const totalSize = files.reduce((n, f) => n + f.size, 0);
  const tooLarge = totalSize > LARGE_FILE_WARN_BYTES;
  const estimatedUploadTime =
    totalSize > 0 ? formatEta(totalSize / ESTIMATED_UPLOAD_BYTES_PER_SECOND) : "—";
  const passphraseStrength = describePassphrase(passphrase);

  const addFiles = (incoming: File[]) => {
    // De-dupe by name+size so re-dropping doesn't double-add.
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}:${f.size}`));
      const merged = [...prev];
      for (const f of incoming) {
        const key = `${f.name}:${f.size}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(f);
        }
      }
      return merged;
    });
  };

  const removeFile = (idx: number) =>
    setFiles((prev) => prev.filter((_, i) => i !== idx));

  const moveFile = (idx: number, direction: -1 | 1) => {
    setFiles((prev) => {
      const nextIndex = idx + direction;
      if (nextIndex < 0 || nextIndex >= prev.length) return prev;
      const next = [...prev];
      const [file] = next.splice(idx, 1);
      next.splice(nextIndex, 0, file);
      return next;
    });
  };

  const renameFile = (idx: number, name: string) => {
    setFiles((prev) =>
      prev.map((file, i) => (i === idx ? copyFileWithName(file, name) : file)),
    );
  };

  const resetLocal = () => {
    setFiles([]);
    setText("");
    setFileNote("");
    setSummary(null);
    onReset();
  };

  const handleCreate = () => {
    const note = fileNote.trim();
    const payload =
      mode === "text"
        ? [textToFile(text)]
        : note
          ? [...files, textToFile(note)]
          : files;
    if (payload.length === 0) return;
    setSummary(summarize(payload, mode === "text", !!note));
    onStart(
      payload,
      usePassphrase ? passphrase : undefined,
      expirySeconds,
      deliveryMode,
      deliveryMode === "store" ? burnAfter : false,
    );
    // The form can extend well below the fold. Once it turns into upload or
    // invite details, bring the top of this panel (heading, then the link)
    // back into view instead of leaving the user near the footer. Scrolling
    // to the panel rather than the page top matters on phones, where the
    // page top is the masthead and the link would sit below the fold.
    const card = cardRef.current;
    if (card && card.getBoundingClientRect().top < 0) {
      card.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const canCreate =
    (mode === "files" ? files.length > 0 : text.trim().length > 0) &&
    (!usePassphrase || passphrase.length >= 4);

  const generatePassphrase = () => {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    setPassphrase(
      Array.from(bytes, (byte) => PASSPHRASE_WORDS[byte % PASSPHRASE_WORDS.length]).join("-"),
    );
  };

  // ---- Store-and-forward: uploaded, ready to share (sender can leave) ----
  if (phase === "stored" && state?.inviteUrl) {
    return (
      <div className="card" ref={cardRef}>
        <h2 className="card__title">Share this link</h2>
        <SummaryLine summary={summary} />
        <InviteLink
          url={state.inviteUrl}
          expiresAt={state.expiresAt ?? null}
          hasPassphrase={state.requiresPassphrase}
        />
        <p className="card__hint u-mt-14">
          Your {state.itemCount > 1 ? `${state.itemCount} files are` : "file is"}{" "}
          encrypted and stored. Your recipient can download{" "}
          {state.itemCount > 1 ? "them" : "it"} any time before the link expires.{" "}
          <strong>You can close this tab now.</strong>
        </p>
        <div className="audit-panel">
          <div className="audit-panel__row">
            <strong>Delivery receipt</strong>
            <span>Upload complete. Download confirmation happens on the recipient's device.</span>
          </div>
          <div className="audit-panel__row">
            <strong>Stored copy</strong>
            <span>
              {burnAfter
                ? `Deleted once your recipient confirms they saved it, or after ${STORE_TTL_HOURS} hours.`
                : `Deleted automatically after ${STORE_TTL_HOURS} hours.`}
            </span>
          </div>
        </div>
        {onDeleteStored && (
          <>
            <button
              className="btn btn--ghost btn--block u-mt-18"
              onClick={async () => {
                if (deleting) return;
                setDeleting(true);
                try {
                  await onDeleteStored();
                } finally {
                  setDeleting(false);
                }
              }}
              disabled={deleting}
              aria-busy={deleting}
            >
              {deleting ? "Deleting…" : "Delete stored copy now"}
            </button>
            <p className="card__hint u-mt-6">
              Sent it to the wrong person? Delete it now. This only works from
              this tab.
            </p>
          </>
        )}
        {state.error && (
          <p className="error-text" role="alert">
            {state.error}
          </p>
        )}
        <button className="btn btn--ghost btn--block u-mt-14" onClick={resetLocal}>
          Send something else
        </button>
      </div>
    );
  }

  // ---- Store-and-forward: sender deleted the stored copy ----
  if (phase === "deleted") {
    return (
      <div className="card" ref={cardRef}>
        <h2 className="card__title u-center">Stored copy deleted</h2>
        <p className="card__hint u-center">
          The encrypted copy was removed from the server. The link no longer
          works.
        </p>
        <button className="btn btn--block u-mt-14" onClick={resetLocal}>
          Send something else
        </button>
      </div>
    );
  }

  // ---- Completed ----
  if (phase === "complete" && state?.role === "initiator") {
    const count = state.itemCount;
    return (
      <div className="card" ref={cardRef}>
        <div className="success-icon"><AppIcon icon={CheckCircle} size={44} weight="duotone" /></div>
        <h2 className="card__title u-center">
          {state.delivered ? "Delivered securely" : "Sent securely"}
        </h2>
        <p className="card__hint u-center">
          {count > 1 ? `${count} items were` : "Your item was"} encrypted
          end-to-end and {state.delivered ? "confirmed received by your recipient" : "sent"}{" "}
          peer-to-peer. The room is destroyed and keys cleared from memory.
        </p>
        <div className="audit-panel u-mt-14">
          <div className="audit-panel__row">
            <strong>Delivery receipt</strong>
            <span>{state.delivered ? "Receiver acknowledged the full transfer." : "Sent without final acknowledgement."}</span>
          </div>
          <div className="audit-panel__row">
            <strong>Mode</strong>
            <span>Live peer-to-peer</span>
          </div>
        </div>
        <SafetyCode code={state.fingerprint} peer="recipient" />
        <button className="btn btn--block u-mt-18" onClick={resetLocal}>
          Send something else
        </button>
      </div>
    );
  }

  // ---- Error / expired / peer-left / cancelled ----
  if (
    phase === "error" ||
    phase === "expired" ||
    phase === "peer-left" ||
    phase === "cancelled"
  ) {
    const title =
      phase === "expired"
        ? "Invite expired"
        : phase === "peer-left"
          ? "Peer disconnected"
          : phase === "cancelled"
            ? "Transfer cancelled"
            : "Something went wrong";
    return (
      <div className="card" ref={cardRef}>
        <h2 className="card__title">{title}</h2>
        <p className={phase === "cancelled" ? "card__hint" : "error-text"} role="alert">
          {phase === "cancelled"
            ? "You cancelled the transfer. You can start a new one anytime."
            : state?.error ??
              (phase === "expired"
                ? "The invite link expired before the transfer completed."
                : "The other peer left before the transfer finished. Check both devices are online, then start again.")}
        </p>
        <button className="btn btn--block u-mt-16" onClick={resetLocal}>
          Start over
        </button>
      </div>
    );
  }

  const heading = !started
    ? "Send files or text"
    : phase === "transferring"
      ? `Sending ${summary?.noun ?? "your files"}`
      : phase === "uploading"
        ? `Uploading ${summary?.noun ?? "your files"}`
        : "Share this link";

  return (
    <div className="card" ref={cardRef}>
      <h2 className="card__title">{heading}</h2>
      {started && <SummaryLine summary={summary} />}

      {!started && (
        <div className="tabs" role="tablist">
          <button
            className={`tab ${mode === "files" ? "tab--active" : ""}`}
            role="tab"
            aria-selected={mode === "files"}
            onClick={() => setMode("files")}
          >
            <AppIcon icon={Paperclip} size={18} weight="bold" /> Files
          </button>
          <button
            className={`tab ${mode === "text" ? "tab--active" : ""}`}
            role="tab"
            aria-selected={mode === "text"}
            onClick={() => setMode("text")}
          >
            <AppIcon icon={NotePencil} size={18} weight="bold" /> Text
          </button>
        </div>
      )}

      {/* FILES MODE */}
      {mode === "files" && !started && (
        <>
          <div className="u-mt-14">
            <FileDropzone onFiles={addFiles} disabled={started} />
          </div>

          {files.length > 0 && (
            <div className="file-list">
              {files.map((f, i) => (
                <div className="file-pill file-pill--editable" key={`${f.name}:${f.size}:${i}`}>
                  <div className="file-pill__meta">
                    <input
                      className="input input--compact"
                      value={f.name}
                      aria-label={`Rename ${f.name}`}
                      onChange={(e) => renameFile(i, e.target.value)}
                    />
                    <div className="file-pill__size">
                      {formatBytes(f.size)} · {f.type || "unknown type"}
                    </div>
                  </div>
                  <div className="file-actions">
                    <button
                      className="btn btn--ghost btn--sm"
                      onClick={() => moveFile(i, -1)}
                      disabled={i === 0}
                    >
                      Move up
                    </button>
                    <button
                      className="btn btn--ghost btn--sm"
                      onClick={() => moveFile(i, 1)}
                      disabled={i === files.length - 1}
                    >
                      Move down
                    </button>
                    <button className="btn btn--ghost btn--sm" onClick={() => removeFile(i)}>
                      Remove
                    </button>
                  </div>
                </div>
              ))}
              <div className="file-list__total">
                {files.length} item{files.length > 1 ? "s" : ""} ·{" "}
                {formatBytes(totalSize)} total · about {estimatedUploadTime} at 10 Mbps
              </div>
              <label className="label" htmlFor="file-note">
                Optional message
              </label>
              <textarea
                id="file-note"
                className="input textarea textarea--compact"
                placeholder="Add a note that arrives as a small text file."
                value={fileNote}
                onChange={(e) => setFileNote(e.target.value)}
                rows={3}
              />
            </div>
          )}

          {tooLarge && (
            <div className="warn">
              <AppIcon icon={Warning} />
              <span>
                Large file selected — Live Send has no 2 GB cap. On iPhone Safari,
                large single files use temporary device storage. Keep Safari open
                and tap Save to Files when receiving finishes. The receiving device
                needs enough free space. Send large videos one at a time.
              </span>
            </div>
          )}
        </>
      )}

      {/* TEXT MODE */}
      {mode === "text" && !started && (
        <>
          <label className="label" htmlFor="text-input">
            Text / message to send
          </label>
          <textarea
            id="text-input"
            className="input textarea"
            placeholder="Paste a password, address, note… it's encrypted end-to-end."
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={5}
          />
        </>
      )}

      {/* Options (only before starting, with something to send) */}
      {!started && (mode === "files" ? files.length > 0 : text.trim().length > 0) && (
        <>
          <label className="label">Delivery method</label>
          <div className="mode-options">
            <button
              type="button"
              className={`mode-option ${deliveryMode === "live" ? "mode-option--active" : ""}`}
              onClick={() => setDeliveryMode("live")}
              aria-pressed={deliveryMode === "live"}
            >
              <div className="mode-option__title">
                <AppIcon icon={Lightning} size={19} weight="fill" />
                Live <span className="mode-option__tag">Most private</span>
              </div>
              <div className="mode-option__desc">
                Sent live between browsers. SecureSend doesn't store a copy. You
                and the recipient must both keep the app open at the same time.
              </div>
            </button>
            <button
              type="button"
              className={`mode-option ${deliveryMode === "store" ? "mode-option--active" : ""}`}
              onClick={() => setDeliveryMode("store")}
              aria-pressed={deliveryMode === "store"}
            >
              <div className="mode-option__title">
                <AppIcon icon={Archive} size={19} weight="duotone" />
                Send for later
              </div>
              <div className="mode-option__desc">
                Encrypted in your browser, then stored temporarily so your
                recipient can download anytime — you can close the app once it
                uploads. SecureSend only holds scrambled data it can't read, and
                it's auto-deleted after the link expires.
              </div>
            </button>
          </div>

          {deliveryMode === "store" ? (
            <>
              <div className="label">Stored copy</div>
              <p className="field-note">
                Expires after {STORE_TTL_HOURS} hours, then the encrypted copy is
                permanently deleted.
              </p>
            </>
          ) : (
            <>
              <label className="label" htmlFor="expiry-select">
                Invite link expires after
              </label>
              <select
                id="expiry-select"
                className="input"
                value={expirySeconds}
                onChange={(e) => setExpirySeconds(Number(e.target.value))}
              >
                {EXPIRY_OPTIONS.map((opt) => (
                  <option key={opt.seconds} value={opt.seconds}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </>
          )}

          <div className="label">Options</div>
          {deliveryMode === "store" && (
            <label className="check">
              <input
                type="checkbox"
                checked={burnAfter}
                onChange={(e) => setBurnAfter(e.target.checked)}
              />
              <span>
                <span className="check__title">Burn after download</span>
                <span className="check__desc">
                  Delete the stored copy once your recipient confirms they saved
                  it. Until then, anyone with the full link can still download it.
                </span>
              </span>
            </label>
          )}

          <label className="check">
            <input
              type="checkbox"
              checked={usePassphrase}
              onChange={(e) => setUsePassphrase(e.target.checked)}
            />
            <span>
              <span className="check__title">Protect with a passphrase (recommended)</span>
              <span className="check__desc">
                Your recipient needs the link and the passphrase. Send the
                passphrase separately, for example by phone.
              </span>
            </span>
          </label>
          {usePassphrase && (
            <>
              <PassphraseInput
                id="send-passphrase"
                value={passphrase}
                onChange={setPassphrase}
                placeholder="At least 4 characters"
                autoComplete="new-password"
              />
              <div className="row row--wrap u-mt-8">
                <span className="pill">Passphrase strength: {passphraseStrength}</span>
                <button className="btn btn--ghost btn--sm" type="button" onClick={generatePassphrase}>
                  Generate passphrase
                </button>
              </div>
            </>
          )}

          <details className="details-panel u-mt-14">
            <summary>What can the server see?</summary>
            <p>
              Live mode uses the server only to introduce the two browsers. Send
              for later stores encrypted bytes, file metadata, expiry, and size.
              File contents, passphrases, and decryption keys stay in browsers.
            </p>
          </details>

          <details className="details-panel">
            <summary>Transfer security details</summary>
            <div className="audit-panel">
              <div className="audit-panel__row">
                <strong>Mode</strong>
                <span>{deliveryMode === "live" ? "Live peer-to-peer" : "Send for later"}</span>
              </div>
              <div className="audit-panel__row">
                <strong>Items</strong>
                <span>{mode === "files" ? files.length + (fileNote.trim() ? 1 : 0) : 1}</span>
              </div>
              <div className="audit-panel__row">
                <strong>Passphrase</strong>
                <span>{usePassphrase ? "Required" : "Link secret only"}</span>
              </div>
              <div className="audit-panel__row">
                <strong>Expiry</strong>
                <span>{deliveryMode === "store" ? `Stored copy deleted after ${STORE_TTL_HOURS} hours` : EXPIRY_OPTIONS.find((opt) => opt.seconds === expirySeconds)?.label}</span>
              </div>
            </div>
          </details>

          <button
            className="btn btn--block u-mt-18"
            onClick={handleCreate}
            disabled={!canCreate}
          >
            <AppIcon icon={LockKey} size={18} weight="bold" /> Create secure invite
          </button>
        </>
      )}

      {/* Invite link + waiting state (live P2P only) */}
      {started &&
        state?.transferMode === "live" &&
        state?.inviteUrl &&
        phase !== "transferring" && (
          <>
            <InviteLink
              url={state.inviteUrl}
              expiresAt={state.expiresAt ?? null}
              hasPassphrase={state.requiresPassphrase}
            />
            <SafetyCode code={state.fingerprint} peer="recipient" />
            <div className="status u-mt-14" role="status" aria-live="polite">
              <span className="dot dot--live" /> {statusText}
            </div>
          </>
        )}

      {/* Transfer progress */}
      {phase === "transferring" && (
        <>
          <TransferProgressView
            progress={state?.progress ?? null}
            label="Encrypting & sending…"
          />
          <SafetyCode code={state?.fingerprint ?? null} peer="recipient" />
          <ConnectionBadge type={state?.connectionType ?? null} />
          {state?.recoveringConnection && (
            <div className="warn" role="status">
              <AppIcon icon={ArrowsClockwise} />
              <span>
                Connection health: recovering. Keep both tabs open; SecureSend
                will retry the route automatically.
              </span>
            </div>
          )}
          <button
            className="btn btn--danger-outline btn--block u-mt-18"
            onClick={onCancel}
          >
            Cancel transfer
          </button>
        </>
      )}

      {/* Store-and-forward upload progress */}
      {phase === "uploading" && (
        <>
          <TransferProgressView
            progress={state?.progress ?? null}
            label="Encrypting & uploading…"
          />
          <p className="card__hint u-mt-8">
            Uploads can resume automatically after brief network drops. Keep this
            tab open until the share link appears.
          </p>
          <button
            className="btn btn--danger-outline btn--block u-mt-18"
            onClick={onCancel}
          >
            Cancel upload
          </button>
        </>
      )}

      {started && state?.transferMode === "live" && phase !== "transferring" && (
        <button
          className="btn btn--ghost btn--block u-mt-18"
          onClick={onCancel}
        >
          Cancel
        </button>
      )}
    </div>
  );
}

function senderStatus(phase: string): string {
  switch (phase) {
    case "creating-room":
      return "Creating secure room…";
    case "waiting-for-peer":
      return "Waiting for your recipient to open the link…";
    case "peer-connected":
      return "Recipient connected. Exchanging keys…";
    case "key-exchange":
      return "Performing ECDH key exchange…";
    case "connecting-webrtc":
      return "Establishing peer-to-peer connection…";
    default:
      return "Working…";
  }
}

function copyFileWithName(file: File, name: string): File {
  const nextName = name.trim() || file.name;
  return new File([file], nextName, {
    type: file.type || "application/octet-stream",
    lastModified: file.lastModified,
  });
}

function describePassphrase(passphrase: string): string {
  if (passphrase.length >= 18) return "strong";
  if (passphrase.length >= 10) return "good";
  if (passphrase.length >= 4) return "okay";
  return "too short";
}

/** Summarize what's being sent for the invite and progress screens. */
function summarize(payload: File[], isText: boolean, hasNote: boolean): SendSummary {
  const totalBytes = payload.reduce((n, f) => n + f.size, 0);
  if (isText) {
    return { label: "A text message", noun: "your message", totalBytes, names: [] };
  }
  const fileCount = hasNote ? payload.length - 1 : payload.length;
  const names = payload.map((f, i) => (hasNote && i === payload.length - 1 ? "Your message" : f.name));
  if (fileCount === 1 && !hasNote) {
    return { label: payload[0].name, noun: "your file", totalBytes, names };
  }
  const files = `${fileCount} file${fileCount === 1 ? "" : "s"}`;
  return {
    label: hasNote ? `${files} and a message` : files,
    noun: files,
    totalBytes,
    names,
  };
}

/** One line saying what's being sent; with several items, names expand. */
function SummaryLine({ summary }: { summary: SendSummary | null }) {
  if (!summary) return null;
  const text = `${summary.label} · ${formatBytes(summary.totalBytes)}`;
  if (summary.names.length <= 1) {
    return (
      <p className="send-summary">
        <AppIcon icon={Files} size={17} />
        <span>{text}</span>
      </p>
    );
  }
  return (
    <details className="send-summary send-summary--list">
      <summary>
        <AppIcon icon={Files} size={17} />
        <span>{text}</span>
        <span className="send-summary__toggle" aria-hidden />
      </summary>
      <ul>
        {summary.names.map((name, i) => (
          <li key={`${name}:${i}`}>{name}</li>
        ))}
      </ul>
    </details>
  );
}
