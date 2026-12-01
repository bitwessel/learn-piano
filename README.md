# Learn Piano

A web app for learning piano pieces on your own instrument. It shows the sheet music (or falling notes) of a
song and, in wait mode, only moves on when you have played the right notes. It hears them through the
microphone or a MIDI keyboard. Everything runs in the browser: there is no server and no account, and nothing
you play or import leaves your device.

## Quick start

```sh
npm install
npm run dev      # development server, http://localhost:5173
npm test         # unit tests (Vitest)
npm run build    # type check + production build in dist/
npm run preview  # serve dist/ locally
```

Requires a current Node.js LTS release.

## Using it

- **Wait mode** waits for you. Turn on the microphone or connect a MIDI keyboard and play the highlighted
  notes; the run starts when the microphone comes on or with your first key. The on-screen keys and the
  computer keyboard (two rows, starting at `Z` and `Q`) work too.
- **Listen mode** plays the song for you; the speed slider applies here.
- **Left / Both / Right** selects the hand to practise, **Loop** repeats a range of measures.
- `Space` starts and pauses. `→` (or the skip button) skips a step, `←` goes back one. A skipped step
  does not count as played; use it when a note is not recognised.
- In the settings menu, **Octave higher or lower is fine** (on by default) counts a note played an octave
  up or down as right, for keyboards with fewer keys. **Microphone sensitivity** (Normal / High / Very high)
  makes the microphone accept notes more readily: turn it up if played notes are missed, down if wrong notes
  are accepted. On a phone, or with a digital keyboard's own speakers, **High** usually works best. A digital
  keyboard with a USB port is recognised exactly through a MIDI cable (Chrome/Edge on a computer or Android;
  Safari on iPhone/iPad does not support MIDI).
- **Sheet / Roll** switches between sheet music and falling notes. The settings menu offers a continuous
  line or a wrapped page for the sheet.
- Progress per song (furthest point, completions, best accuracy, where you stopped) is kept in the
  browser's local storage.

## Deploying to GitHub Pages

The build uses relative URLs (`base: './'`), so it works unchanged under `https://<user>.github.io/<repo>/`.

1. Push the repository to GitHub, default branch `main`.
2. In the repository: Settings → Pages → Source: **GitHub Actions**.
3. Every push to `main` runs `.github/workflows/deploy.yml`, which tests, builds and publishes `dist/`.

## Adding songs

Put the file in `public/songs/` and add an entry to `public/songs/index.json`:

```json
{
  "id": "my-song",
  "title": "My Song",
  "composer": "Someone",
  "difficulty": 1,
  "format": "simple",
  "file": "songs/my-song.json"
}
```

`id` must be unique, `difficulty` is 1 (easy) to 3 (hard) and optional, and `format` is one of:

| Format     | Files                | What you get                                                        |
| ---------- | -------------------- | ------------------------------------------------------------------- |
| `simple`   | `.json`              | Sheet music and falling notes, written by hand (see below)          |
| `musicxml` | `.musicxml`, `.xml`  | Sheet music as engraved in the file, repeats unrolled, falling notes |
| `mxl`      | `.mxl`               | The same, from a compressed MusicXML file                           |
| `midi`     | `.mid`, `.midi`      | Falling notes only: a MIDI file has no notation                     |

In MusicXML the upper staff is the right hand and the lower staff the left hand. In MIDI the first track
with notes is the right hand and the second the left; a single track is split at middle C.

The same file types can be imported in the app (Import song, or drop a file on the library). Imported
songs are stored in the browser's IndexedDB on that device only; they are not uploaded anywhere.

### The simple song format

One JSON file per song that can be written by hand. It is converted to two-staff piano sheet music when
the song is opened.

```json
{
  "title": "Ode to Joy",
  "composer": "Ludwig van Beethoven",
  "difficulty": 1,
  "tempo": 100,
  "time": "4/4",
  "key": "C",
  "right": [
    "E4/q E4 F4 G4 | G4 F4 E4 D4 | C4 C4 D4 E4 | E4/q. D4/8 D4/h"
  ],
  "left": [
    "C3/w | G3/w | C3/w | [C3 G3]/h [B2 G3]/h"
  ]
}
```

Fields:

| Field           | Meaning                                                                                              |
| --------------- | ---------------------------------------------------------------------------------------------------- |
| `title`         | Required.                                                                                            |
| `composer`      | Optional.                                                                                            |
| `difficulty`    | Optional: 1 (easy), 2 or 3 (hard).                                                                   |
| `tempo`         | Beats per minute; a beat is the bottom number of the time signature. Default 100.                    |
| `time`          | Time signature, e.g. `"4/4"`, `"3/4"`, `"6/8"`. Default `"4/4"`.                                     |
| `key`           | A name (`"C"`, `"G"`, `"Bb"`, `"F#"`, `"Am"`, `"C minor"`) or the number of sharps (positive) or flats (negative). Default `"C"`. |
| `pickup`        | `true` when the song starts with an upbeat: the first bar may then be shorter than a full bar, and the last bar may be shortened by the same amount. |
| `right`, `left` | The notes of each hand: one string or a list of strings (one per line of music keeps the file readable). At least one hand is required; a missing hand is filled with rests. Both hands must have the same number of bars. |
| `comment`       | Free text, ignored.                                                                                  |

Notes: bars are separated by `|`, the notes inside a bar by spaces. Every bar must be exactly full.

| Syntax         | Meaning                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `C4/q`         | A note: name, octave, `/`, length. C4 is middle C; the octave number changes at C (… A3 B3 C4 D4 …). Note names are upper-case. |
| `F#4` `Bb3`    | Sharp `#` and flat `b` (also `##` and `bb`). Always write the note you actually play: in G major the F sharp is still written `F#4`, and a plain `F4` means F natural. The sheet shows the right accidentals automatically. |
| lengths        | `w` whole, `h` half, `q` quarter, `8` eighth, `16` sixteenth, `32`; add `.` for a dotted note (`q.`), `..` for double-dotted. The length may be left out: the note then gets the length of the note before it (`C4/q D4 E4 F4` is four quarter notes). |
| `r/q`          | A rest of the given length.                                                                          |
| `R`            | A whole bar of rest, whatever the time signature (alone in its bar).                                 |
| `[C4 E4 G4]/h` | A chord: notes played together.                                                                      |
| `C4/h~`        | A tie: the note is held into the next note, which must be the same pitch (also across a bar line). `[C4 E4]/h~` ties every note of a chord, `[C4~ E4]/h` only the C. |
| `C4/q:1`       | Fingering, 1 = thumb … 5 = little finger. For a chord one digit per note in the order written: `[C4 E4 G4]/h:135`. |
| `clef:bass`    | Switch this hand's staff to the bass clef (or `clef:treble`) from here on. The right hand starts in the treble clef, the left hand in the bass clef. |

Not supported: triplets, grace notes, repeats, several independent voices in one hand, changes of key, time
or tempo. Use a MusicXML file for such pieces.

## How note recognition works

With a MIDI keyboard the app receives exact key presses, so recognition is exact and wrong notes are
counted.

With the microphone the app does not transcribe what it hears. It knows which notes come next and only
checks whether those were just struck:

- Every ~20 ms it takes FFT spectra of three lengths (about 90, 180 and 360 ms) of the latest audio. Long
  windows separate a key from its ringing neighbours, short ones react faster.
- A note counts when the spectral peaks that just rose abruptly contain a pattern of its partials that only
  this key explains. A rise must be fresh: a partial that merely swells back while a string keeps ringing
  is not a new strike, and a repeated note needs a new attack.
- A lower key whose harmonic lands on the expected note is ruled out by looking for the partials only that
  lower key would have (sub-harmonic veto). In a chord every note has to show partials of its own.
- The tuning of the instrument is followed automatically, so a piano that is somewhat flat still works.

Tips: play in a quiet room, put the device close to the piano, and allow the microphone without voice
processing (the app asks the browser to switch off echo cancellation, noise suppression and automatic
gain). A MIDI connection is always the more reliable option.

Known limits:

- A note that coincides with a low harmonic of another expected, lower note (octave doublings and the
  like) cannot be told apart from that lower note. It is accepted together with it.
- The microphone never reports wrong notes, so accuracy is only shown for runs played with a MIDI keyboard
  or the on-screen keys.
- A note is occasionally missed, mostly in chords and where the same strings are still ringing from a
  moment ago. Strike it again, or press `→` to skip that step.
- Loud background sound (talking, other music) lowers the hit rate.

## Browser support

- Developed and tested in Chrome. It only uses standard web APIs (Web Audio, `getUserMedia`, IndexedDB)
  that current versions of Edge, Firefox and Safari provide as well.
- The microphone needs a secure page: `https://` or `localhost`.
- MIDI keyboards need Web MIDI: Chrome, Edge and Firefox on a desktop. Safari and all browsers on iPhone
  and iPad do not have it; use the microphone there.
- Sound starts with the first click or key press, as browsers require.

## Project structure

| Path                 | Contents                                                                             |
| -------------------- | ------------------------------------------------------------------------------------ |
| `src/main.ts`        | Entry point and the two-screen hash router (`#/` library, `#/song/<id>` practice)    |
| `src/types.ts`       | Types shared by all modules (song model, note sources, session state, settings)      |
| `src/store.ts`       | Settings and progress in local storage                                               |
| `src/audio/`         | Audio context, sampled piano, FFT, note detector, microphone input                   |
| `src/input/`         | Key-based note sources: on-screen/computer keys and Web MIDI                         |
| `src/engine/`        | The practice session: wait mode, listen mode, hands, loops, statistics               |
| `src/songs/`         | Song library, simple-format and MIDI converters, IndexedDB store for imported songs  |
| `src/sheet/`         | Sheet music view on top of OpenSheetMusicDisplay, and the timeline derived from it   |
| `src/ui/`            | Library and practice screens, keyboard, falling-notes roll, toolbar, overlays        |
| `src/util/`          | Small helpers (event emitter)                                                        |
| `public/songs/`      | Built-in songs and their index                                                       |
| `public/samples/`    | Piano samples                                                                        |
| `tests/`             | Unit tests, including the detector evaluation suites                                 |
| `.github/workflows/` | GitHub Pages deployment                                                              |

## Credits and licences

- Sheet music rendering: [OpenSheetMusicDisplay](https://opensheetmusicdisplay.org/), BSD-3-Clause.
- MIDI file parsing: [@tonejs/midi](https://github.com/Tonejs/Midi), MIT.
- Piano samples: Salamander Grand Piano by Alexander Holm, CC BY 3.0, converted to MP3.
- The built-in songs are public-domain compositions in arrangements made for this project.
