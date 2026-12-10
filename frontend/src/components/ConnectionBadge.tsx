import { ConnectionType } from "../lib/webrtc";
import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import { Lightning } from "@phosphor-icons/react/Lightning";
import { AppIcon } from "./AppIcon";

interface Props {
  type: ConnectionType | null;
}

/**
 * Shows how the two peers are connected once ICE settles:
 *   - direct: a true peer-to-peer link (no relay).
 *   - relay : traffic is relayed through a TURN server (still encrypted
 *             end-to-end; TURN only sees ciphertext). Used when a direct path
 *             can't be established (e.g. strict/cellular NAT).
 */
export function ConnectionBadge({ type }: Props) {
  if (!type || type === "unknown") return null;

  if (type === "relay") {
    return (
      <div className="conn-badge conn-badge--relay" title="Relayed via TURN — still end-to-end encrypted">
        <AppIcon icon={ArrowsClockwise} size={17} weight="bold" />
        <span>
          Connection health: fallback relay via TURN. Still end-to-end encrypted
          — the relay only sees scrambled data.
        </span>
      </div>
    );
  }

  return (
    <div className="conn-badge conn-badge--direct" title="Direct peer-to-peer connection">
      <AppIcon icon={Lightning} size={17} weight="fill" />
      <span>Connection health: direct peer-to-peer connection</span>
    </div>
  );
}
