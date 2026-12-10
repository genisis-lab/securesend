import { useState } from "react";
import { Eye } from "@phosphor-icons/react/Eye";
import { EyeSlash } from "@phosphor-icons/react/EyeSlash";
import { AppIcon } from "./AppIcon";

interface Props {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoComplete?: string;
  /** Submit on Enter (e.g. unlock). */
  onEnter?: () => void;
  describedBy?: string;
}

/** Password field with a show/hide toggle, so long passphrases can be checked. */
export function PassphraseInput({
  id,
  value,
  onChange,
  placeholder,
  autoComplete = "off",
  onEnter,
  describedBy,
}: Props) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="passphrase-field">
      <input
        id={id}
        className="input"
        type={visible ? "text" : "password"}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && onEnter) onEnter();
        }}
        autoComplete={autoComplete}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        aria-describedby={describedBy}
      />
      <button
        type="button"
        className="passphrase-field__toggle"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? "Hide passphrase" : "Show passphrase"}
        aria-pressed={visible}
      >
        <AppIcon icon={visible ? EyeSlash : Eye} size={18} />
      </button>
    </div>
  );
}
