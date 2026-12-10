/**
 * HowItWorks — plain-language explainer shown at the bottom of the app.
 * No jargon: describes the flow for both delivery methods. Shown on the home
 * screen only; recipients opening a link get their own instructions.
 */
export function HowItWorks() {
  return (
    <section className="how" aria-labelledby="how-title">
      <h2 id="how-title" className="how__title">
        How it works
      </h2>

      <ol className="how__steps">
        <li className="how__step">
          <span className="how__num">1</span>
          <div>
            <strong>Pick a file and create an invite.</strong> Your file gets
            locked (encrypted) right here in your browser before anything leaves
            your device.
          </div>
        </li>
        <li className="how__step">
          <span className="how__num">2</span>
          <div>
            <strong>Share the link.</strong> Send the invite link to your friend
            however you like — message, email, AirDrop. The link holds the secret
            “key” to unlock the file, so only someone with the link can open it.
          </div>
        </li>
        <li className="how__step">
          <span className="how__num">3</span>
          <div>
            <strong>They open the link.</strong> With <strong>Live</strong>, their
            browser connects <em>directly</em> to yours while you both have the
            page open. With <strong>Send for later</strong>, they download a
            temporary encrypted copy whenever they're ready. Either way, it's
            decrypted only on their device.
          </div>
        </li>
        <li className="how__step">
          <span className="how__num">4</span>
          <div>
            <strong>They save it.</strong> Once it finishes, they get a Save
            prompt (photos can go straight to the camera roll on iPhone).
          </div>
        </li>
      </ol>

      <p className="how__privacy">
        <AppIcon icon={ShieldCheck} size={19} weight="duotone" />
        <span>
          Your file is protected with AES-256 encryption using a key created in
          your browser. With Live transfers the key is exchanged directly between the
          two browsers (ECDH); with Send-for-later it comes from the secret in your
          link. Either way the key is never sent to us or stored anywhere — we can't
          read your files.
        </span>
      </p>
    </section>
  );
}
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { AppIcon } from "./AppIcon";
