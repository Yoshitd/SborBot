# Voice → Arduino

Talk to your laptop, and an Arduino Uno flips a pin. Speech goes to the OpenAI
Realtime API (`gpt-realtime-mini`); when the model decides to act, the function
call lands on the Node server, which writes a command out over USB serial.

The assistant can also **check the weather** (via the free, keyless Open-Meteo
API) and **open Spotify to play a song** — say "what's the weather in Tokyo?" or
"play Bohemian Rhapsody". These run entirely on the server; see "Weather &
Spotify" below.

```
Browser (mic+speaker) ──WS──> Node server ──WSS──> OpenAI Realtime API
                                   │
                                   └──USB serial──> Arduino Uno ──> pins
```

## What you need
- Node.js 18+ (you're on the M-series Mac, so `node -v` should be fine)
- An Arduino Uno + USB cable
- An OpenAI API key

## 1. Flash the Arduino
Open `arduino/voice_control/voice_control.ino` in the Arduino IDE, select your
Uno + port, and upload. The sketch maps:

| spoken device | pin |
|---------------|-----|
| light         | 13  (built-in LED — test with no wiring at all) |
| fan           | 12  |
| led           | 11  |

Pin 13 is the onboard LED, so you can test the whole pipeline before wiring
anything. For a real lamp or fan, drive a **relay module** from these pins —
don't connect mains or a motor directly to the board.

## 2. Configure
```bash
npm install
cp .env.example .env
```
Edit `.env`: paste your `OPENAI_API_KEY`. For `SERIAL_PORT`, run:
```bash
npm run ports
```
and copy the one that looks like your Arduino (`/dev/cu.usbmodem…` on macOS).
Leave `SERIAL_PORT` blank to try the voice loop first in **dry-run mode** — the
server just logs the command it would have sent.

> Note: only one program can hold the serial port at a time. Close the Arduino
> IDE's Serial Monitor before starting the server, or the port will be busy.

## 3. Run
```bash
npm start
```
Open <http://localhost:3000>, click **Start**, allow the mic, and say
"turn on the light". The page shows the transcript and each Arduino action;
the server console shows what's written to serial.

## Weather & Spotify
Both are extra tools the model can call, alongside `set_device`.

- **Weather** needs no setup — ask "what's the weather in Paris?" and the server
  geocodes the place and fetches current conditions from Open-Meteo.
- **Spotify** is macOS-only (it drives the Spotify desktop app via `osascript`).
  - With no setup, "play <song>" runs `open spotify:search:<song>`, which opens
    the Spotify app at the search results.
  - For real autoplay of the top match, create a Spotify app at
    <https://developer.spotify.com/dashboard> and put its `SPOTIFY_CLIENT_ID`
    and `SPOTIFY_CLIENT_SECRET` in `.env`. The server then searches the catalog
    and tells the desktop app to play that exact track. (Spotify must be
    installed and you may need to grant macOS automation permission the first
    time.)

## Tuning / troubleshooting
- **Model or audio-format rejected?** The Realtime API moves quickly. The model
  name (`MODEL`), voice, and the `format: { type: 'audio/pcm', rate: 24000 }`
  shape are all near the top of `server.js` — adjust there if OpenAI's current
  docs differ.
- **It responds too eagerly / cuts you off.** Raise `silence_duration_ms` in the
  `turn_detection` block in `server.js`.
- **Cost.** With server VAD streaming continuously, silence still counts as
  audio-in. For a quieter bill, add a push-to-talk button later (only stream
  mic audio while a key is held).
- **Add a device.** Add it to the `enum` in the `set_device` tool (server.js)
  *and* to the pin map in the sketch. Keep the two in sync.
