import { useEffect, useMemo, useState } from "react";
import { ReceivedItem } from "../lib/transfer";
import { formatBytes } from "../lib/format";
import {
  buildFile,
  canShareFile,
  downloadBlob,
  isImage,
  isVideo,
  shareFile,
} from "../lib/download";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { DownloadSimple } from "@phosphor-icons/react/DownloadSimple";
import { Image as ImageIcon } from "@phosphor-icons/react/Image";
import { AppIcon } from "./AppIcon";

interface Props {
  item: ReceivedItem;
  /** Auto-download non-media items on mount (only for single-item transfers). */
  autoSave: boolean;
  /** Called when the user actually saves/shares the item (confirms possession,
   *  which fires any deferred burn-after-download). */
  onSaved?: () => void;
  /**
   * Whether this item's save button is the screen's main action. With several
   * items, "Download all" is the main action and per-item saves are secondary.
   */
  primary?: boolean;
}

const TEXT_PREVIEW_LIMIT = 4000;

/** A single received item. Streamed-to-disk items (no in-memory blob) show a
 *  simple confirmation; everything else gets the full preview/share/download. */
export function ReceivedFileItem({ item, autoSave, onSaved, primary = true }: Props) {
  if (item.blob === null) {
    return (
      <div className="received">
        <div className="file-pill">
          <div className="file-pill__meta">
            <div className="file-pill__name">{item.meta.name}</div>
            <div className="file-pill__size">{formatBytes(item.meta.size)}</div>
          </div>
        </div>
        <p className="card__hint u-mt-8 icon-line">
          <AppIcon icon={CheckCircle} size={17} weight="fill" />
          Saved straight to the location you chose.
        </p>
      </div>
    );
  }
  return (
    <ReceivedFileBody
      blob={item.blob}
      meta={item.meta}
      autoSave={autoSave && !item.diskBacked}
      onSaved={onSaved}
      primary={primary}
    />
  );
}

/** Body for items that have an in-memory blob (preview / share / download). */
function ReceivedFileBody({
  blob,
  meta,
  autoSave,
  onSaved,
  primary,
}: {
  blob: Blob;
  meta: ReceivedItem["meta"];
  autoSave: boolean;
  onSaved?: () => void;
  primary: boolean;
}) {
  const [saveHint, setSaveHint] = useState<string | null>(null);
  const [textBody, setTextBody] = useState<string | null>(null);

  const file = useMemo(() => buildFile(blob, meta.name, meta.mime), [blob, meta]);
  const large = meta.size >= 64 * 1024 * 1024;
  const shareable = !large && canShareFile(file);
  const image = isImage(meta.mime);
  const video = isVideo(meta.mime);
  const isText = /^text\//i.test(meta.mime) && meta.size <= TEXT_PREVIEW_LIMIT;

  // Object URL for image preview.
  const previewUrl = useMemo(
    () => (image && !large ? URL.createObjectURL(blob) : null),
    [image, large, blob],
  );
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  // Load text body for inline preview. Rendering alone never confirms a save:
  // only a deliberate action (copy, save, Done) does, so an automated visitor
  // can't trigger burn-after-download.
  useEffect(() => {
    if (isText) {
      blob
        .text()
        .then((t) => setTextBody(t))
        .catch(() => setTextBody(null));
    }
  }, [isText, blob]);

  // Auto-download non-media items on arrival (single-item transfers only).
  // This doesn't confirm the save: the download can fail silently (in-app
  // browsers), so the recipient still confirms with Save or Done.
  const [autoSaved, setAutoSaved] = useState(false);
  useEffect(() => {
    if (autoSave && !autoSaved && !image && !video && !isText) {
      downloadBlob(blob, meta.name);
      setAutoSaved(true);
    }
  }, [autoSave, autoSaved, image, video, isText, blob, meta.name]);

  const handleShare = async () => {
    setSaveHint(null);
    const result = await shareFile(file);
    if (result === "shared") {
      setSaveHint(video ? 'Choose "Save Video".' : 'Choose "Save Image".');
      onSaved?.();
    } else if (result === "failed" || result === "unsupported") {
      downloadBlob(file, file.name);
      setSaveHint("Download started. Wait for it to finish in Safari’s downloads before tapping Done.");
      onSaved?.();
    }
  };

  const handleDownload = () => {
    downloadBlob(blob, meta.name);
    setSaveHint("Download started. Wait for it to finish in Safari’s downloads before tapping Done.");
    onSaved?.();
  };

  const copyText = async () => {
    if (textBody == null) return;
    try {
      await navigator.clipboard.writeText(textBody);
      setSaveHint("Copied to clipboard.");
      onSaved?.();
    } catch {
      setSaveHint("Couldn't copy — select the text manually.");
    }
  };

  return (
    <div className="received">
      <div className="file-pill">
        <div className="file-pill__meta">
          <div className="file-pill__name">{meta.name}</div>
          <div className="file-pill__size">{formatBytes(meta.size)}</div>
        </div>
      </div>

      {large && (
        <p className="card__hint">Your file is ready. Tap Save to Files, wait for the download to finish, then tap Done. You can move the video to Photos from Files.</p>
      )}
      {image && previewUrl && (
        <img
          className="received__preview"
          src={previewUrl}
          alt={meta.name}
        />
      )}

      {isText && textBody != null && (
        <>
          <pre className="received__text">{textBody}</pre>
          <button className="btn btn--ghost btn--block u-mt-8" onClick={copyText}>
            Copy text
          </button>
        </>
      )}

      {(image || video) && shareable && (
        <button
          className={`btn btn--block u-mt-10 ${primary ? "" : "btn--ghost"}`}
          onClick={handleShare}
        >
          <AppIcon icon={ImageIcon} size={18} weight="bold" /> Save to Photos
        </button>
      )}

      <button
        className={`btn btn--block u-mt-10 ${primary && !((image || video) && shareable) ? "" : "btn--ghost"}`}
        onClick={handleDownload}
      >
        <AppIcon icon={DownloadSimple} size={18} weight="bold" />
        {large ? "Save to Files" : (image || video) && shareable ? "Save to Files instead" : "Save file"}
      </button>

      {saveHint && (
        <p className="card__hint u-mt-8 u-center">
          {saveHint}
        </p>
      )}
    </div>
  );
}
