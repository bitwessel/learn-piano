/**
 * Two-row "tracker" layout, addressed by physical key (`KeyboardEvent.code`) so it
 * works on any keyboard layout. Values are semitones above the base C:
 * the Z row starts at the base, the Q row one octave higher.
 */
export const COMPUTER_KEYS: ReadonlyArray<readonly [code: string, semitones: number, label: string]> = [
  ['KeyZ', 0, 'Z'],
  ['KeyS', 1, 'S'],
  ['KeyX', 2, 'X'],
  ['KeyD', 3, 'D'],
  ['KeyC', 4, 'C'],
  ['KeyV', 5, 'V'],
  ['KeyG', 6, 'G'],
  ['KeyB', 7, 'B'],
  ['KeyH', 8, 'H'],
  ['KeyN', 9, 'N'],
  ['KeyJ', 10, 'J'],
  ['KeyM', 11, 'M'],
  ['KeyQ', 12, 'Q'],
  ['Digit2', 13, '2'],
  ['KeyW', 14, 'W'],
  ['Digit3', 15, '3'],
  ['KeyE', 16, 'E'],
  ['KeyR', 17, 'R'],
  ['Digit5', 18, '5'],
  ['KeyT', 19, 'T'],
  ['Digit6', 20, '6'],
  ['KeyY', 21, 'Y'],
  ['Digit7', 22, '7'],
  ['KeyU', 23, 'U'],
  ['KeyI', 24, 'I'],
  ['Digit9', 25, '9'],
  ['KeyO', 26, 'O'],
  ['Digit0', 27, '0'],
  ['KeyP', 28, 'P'],
  ['BracketLeft', 29, '['],
  ['Equal', 30, '='],
  ['BracketRight', 31, ']'],
  // The Z row continues into the Q row's octave; listed last so hints prefer the Q-row letters.
  ['Comma', 12, ','],
  ['KeyL', 13, 'L'],
  ['Period', 14, '.'],
  ['Semicolon', 15, ';'],
  ['Slash', 16, '/'],
];

const BY_CODE = new Map(COMPUTER_KEYS.map(([code, semitones]) => [code, semitones]));

export function semitonesForCode(code: string): number | undefined {
  return BY_CODE.get(code);
}
