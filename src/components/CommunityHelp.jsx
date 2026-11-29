import Icon from './Icon.jsx'
import { DISCORD_URL } from '../community'
import './CommunityHelp.css'

// Settings' pointer to the ArrView Discord, as the README's Help and community section points there. It opens in a new tab,
// so Settings stays where it was.
export default function CommunityHelp() {
  return (
    <section className="community-help card" aria-labelledby="community-title">
      <h2 id="community-title">Help and community</h2>
      <p>Questions, ideas or something not working? Ask in the ArrView Discord.</p>
      <p>
        <a href={DISCORD_URL} target="_blank" rel="noopener noreferrer"><Icon name="arrow-square-out" /> Join the ArrView Discord</a>
      </p>
    </section>
  )
}
