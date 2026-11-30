/**
 * UI-only flags that are not part of the shared `Settings` contract.
 * Kept under their own key so the store's schema stays untouched.
 */
const HINT_KEY = 'learn-piano:hint-dismissed';

export function isHintDismissed(): boolean {
  try {
    return localStorage.getItem(HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function dismissHint(): void {
  try {
    localStorage.setItem(HINT_KEY, '1');
  } catch {
    // Private mode / storage disabled: the hint simply shows again next time.
  }
}
