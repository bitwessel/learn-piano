import './styles.css';
import type { Screen } from './ui/dom';
import { mountLibrary } from './ui/library';
import { mountPractice } from './ui/practice';

const root = document.getElementById('app')!;
let current: Screen | null = null;

/** `#/` → library, `#/song/<id>` → practice. Anything else falls back to the library. */
function route(): void {
  current?.dispose();
  const song = /^#\/song\/(.+)$/.exec(window.location.hash);
  current = song ? mountPractice(root, decodeURIComponent(song[1])) : mountLibrary(root);
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', route);
route();
