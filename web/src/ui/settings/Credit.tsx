/** Who made this, with a link to follow them. Shown in Settings and in Help. */
import '../chat/base.css';
import { CREATOR_PICTURE, FOLLOW_URL } from '../creator';
import './settings.css';


export function Credit() {
  return (
    <a class="set-credit" href={FOLLOW_URL} target="_blank" rel="noopener noreferrer" aria-label="Built by @RitOnchain. Follow on X (opens in a new tab)">
      <img src={CREATOR_PICTURE} alt="" width="40" height="40" loading="lazy" decoding="async" />
      <span class="set-credit-text">
        <b>Built by @RitOnchain</b>
        <span>Follow on X</span>
      </span>
    </a>
  );
}
