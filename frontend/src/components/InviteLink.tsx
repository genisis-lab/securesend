import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { Check } from "@phosphor-icons/react/Check";
import { Copy } from "@phosphor-icons/react/Copy";
import { QrCode } from "@phosphor-icons/react/QrCode";
import { ShareNetwork } from "@phosphor-icons/react/ShareNetwork";
import { Warning } from "@phosphor-icons/react/Warning";
import { INVITE_TTL_SECONDS } from "../lib/config";
import { AppIcon } from "./AppIcon";

interface Props {
  url: string;
  /** Absolute epoch-ms expiry from the server, or null until known. */
  expiresAt: number | null;
  /** The sender set a passphrase, so the warning says to send it separately. */
  hasPassphrase?: boolean;
}

/** Whether this browser can open the native share sheet for a URL. */
function canShareUrl(url: string): boolean {
  if (typeof navigator === "undefined" || typeof navigator.share !== "function") {
    return false;
  }
  try {
    return navigator.canShare ? navigator.canShare({ url }) : true;
  } catch {
    return false;
  }
}

/**
 * Shows the invite link with Share (where the platform has a share sheet),
 * Copy, a QR code, and a live expiry countdown.
 */
export function InviteLink({ url, expiresAt, hasPassphrase = false }: Props) {
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [remaining, setRemaining] = useState(() => computeRemaining(expiresAt));
  const [shareable] = useState(() => canShareUrl(url));
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const tick = () => setRemaining(computeRemaining(expiresAt));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [expiresAt]);

  // Render the QR lazily the first time it's shown.
  useEffect(() => {
    if (showQr && !qrDataUrl) {
      QRCode.toDataURL(url, {
        errorCorrectionLevel: "M",
        margin: 1,
        width: 240,
        color: { dark: "#0b1020", light: "#ffffff" },
      })
        .then(setQrDataUrl)
        .catch(() => setQrDataUrl(null));
    }
  }, [showQr, qrDataUrl, url]);

  const selectLink = () => inputRef.current?.select();

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be blocked; select the text so it can be copied by hand.
      setCopied(false);
      selectLink();
    }
  };

  const share = async () => {
    try {
      await navigator.share({ title: "SecureSend invite", url });
    } catch (err) {
      // Closing the share sheet is not an error; anything else falls back to copy.
      if (err instanceof DOMException && err.name === "AbortError") return;
      await copy();
    }
  };

  const expired = remaining <= 0;
  const countdown = formatCountdown(remaining);

  return (
    <div className="invite">
      <label className="label" htmlFor="invite-url">
        Secure invite link
      </label>
      <input
        id="invite-url"
        ref={inputRef}
        className="input invite__url"
        readOnly
        value={url}
        onFocus={selectLink}
      />

      <div className="invite__actions">
        {shareable && (
          <button className="btn" onClick={share} disabled={expired}>
            <AppIcon icon={ShareNetwork} size={18} weight="bold" /> Share link
          </button>
        )}
        <button
          className={`btn ${shareable ? "btn--ghost" : ""}`}
          onClick={copy}
          disabled={expired}
        >
          <AppIcon icon={copied ? Check : Copy} size={18} weight="bold" />
          {copied ? "Copied" : "Copy link"}
        </button>
        <button
          className="btn btn--ghost"
          onClick={() => setShowQr((v) => !v)}
          disabled={expired}
          aria-expanded={showQr}
        >
          <AppIcon icon={QrCode} size={18} weight="bold" />
          {showQr ? "Hide QR code" : "QR code"}
        </button>
      </div>

      {showQr && !expired && (
        <div className="qr">
          {qrDataUrl ? (
            <img className="qr__img" src={qrDataUrl} alt="Invite link QR code" />
          ) : (
            <div className="qr__loading">Generating QR…</div>
          )}
          <p className="card__hint u-center u-mt-8">
            Scan with the recipient's camera to open the transfer.
          </p>
        </div>
      )}

      <p className="card__hint invite__expiry">
        {expired ? (
          <strong>This invite has expired. Create a new one.</strong>
        ) : (
          <>
            Expires in <span className="timer">{countdown}</span>
          </>
        )}
      </p>

      <div className="warn">
        <AppIcon icon={Warning} />
        <span>
          {hasPassphrase
            ? "This link holds the key to your files. Share it only with your recipient, and send the passphrase separately, for example by phone."
            : "This link holds the key to your files. Anyone who opens it before it expires can receive them, so share it only with your recipient. For extra protection next time, add a passphrase."}
        </span>
      </div>
    </div>
  );
}

/**
 * Seconds remaining until the absolute expiry time. While the server's
 * `expiresAt` is still unknown (null), fall back to the configured default
 * TTL so the countdown shows a sensible placeholder.
 */
function computeRemaining(expiresAt: number | null): number {
  if (!expiresAt || expiresAt <= 0) return INVITE_TTL_SECONDS;
  return Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
}

/** Format remaining seconds as H:MM:SS or M:SS depending on magnitude. */
function formatCountdown(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const pad = (n: number) => n.toString().padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
