import { useState } from "react";
import { Check } from "@phosphor-icons/react/Check";
import { Copy } from "@phosphor-icons/react/Copy";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { AppIcon } from "./AppIcon";

interface Props {
  code: string | null;
  /** Who the reader should compare with: "recipient" or "sender". */
  peer: "recipient" | "sender";
}

/**
 * The live-transfer safety code (short authentication string). It stays on
 * screen during and after the transfer, so both people have time to compare
 * it: the transfer starts the moment keys are exchanged, which used to leave
 * it visible for only a fraction of a second.
 */
export function SafetyCode({ code, peer }: Props) {
  const [copied, setCopied] = useState(false);
  if (!code) return null;

  const copy = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* clipboard blocked: the code is still on screen to read out */
    }
  };

  return (
    <div className="safety-code" role="group" aria-label="Safety code">
      <div className="safety-code__row">
        <AppIcon icon={ShieldCheck} size={18} weight="duotone" />
        <span className="safety-code__label">Safety code</span>
        <button
          type="button"
          className="btn btn--ghost btn--sm safety-code__copy"
          onClick={copy}
          aria-label="Copy safety code"
        >
          <AppIcon icon={copied ? Check : Copy} size={15} weight="bold" />
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <div className="fingerprint safety-code__value">{code}</div>
      <p className="safety-code__hint">
        Compare it with the {peer} by phone or in person. It should match on both
        screens.
      </p>
    </div>
  );
}
