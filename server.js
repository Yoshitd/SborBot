// server.js
// Browser  <--local WS-->  this server  <--WSS-->  OpenAI Realtime API
//                               |
//                               +--USB serial-->  Arduino Uno
//
// The server holds the OpenAI connection and owns the serial port, so when the
// model decides to call a tool, the function call lands here and goes straight
// out to the Arduino. The browser only does microphone + speaker.

import 'dotenv/config';
import http from 'node:http';
import { exec } from 'node:child_process';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { SerialPort } from 'serialport';
import { ReadlineParser } from '@serialport/parser-readline';

// ---------------------------------------------------------------------------
// Config you might tweak
// ---------------------------------------------------------------------------
const MODEL = 'gpt-realtime-mini';            // the cheap realtime model
const VOICE = 'marin';                        // any supported realtime voice
const SAMPLE_RATE = 24000;                    // realtime audio is 24kHz PCM16
const OPENAI_URL = `wss://api.openai.com/v1/realtime?model=${MODEL}`;

const PORT = process.env.PORT || 3000;
const SERIAL_PATH = process.env.SERIAL_PORT || '';
const SERIAL_BAUD = Number(process.env.SERIAL_BAUD || 115200);

if (!process.env.OPENAI_API_KEY) {
  console.error('Missing OPENAI_API_KEY. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// The instructions that shape how the assistant behaves.
const INSTRUCTIONS = `
You are a friendly voice assistant. You can do three things:
1. Switch physical devices on and off via the set_device tool.
   Available devices: "light", "fan", "led".
2. Report the current weather for a place via the get_weather tool.
3. Open Spotify and play a song via the play_song tool.
When the user asks for any of these, call the matching tool, then confirm
in one short spoken sentence. For weather, read back the temperature and a
quick description. For a song, confirm what's now playing. Keep replies brief
and friendly. If the user asks for a device you do not have, say so plainly.
`.trim();

// The tools the model can call. Keep parameters tight (enums) where possible so
// the model can't invent something the hardware or APIs don't understand.
const TOOLS = [
  {
    type: 'function',
    name: 'set_device',
    description: 'Turn a physical device connected to the Arduino on or off.',
    parameters: {
      type: 'object',
      properties: {
        device: { type: 'string', enum: ['light', 'fan', 'led'] },
        state: { type: 'string', enum: ['on', 'off'] },
      },
      required: ['device', 'state'],
    },
  },
  {
    type: 'function',
    name: 'get_weather',
    description: 'Get the current weather for a city or place name.',
    parameters: {
      type: 'object',
      properties: {
        location: {
          type: 'string',
          description: 'City or place, e.g. "Paris" or "Tokyo, Japan".',
        },
      },
      required: ['location'],
    },
  },
  {
    type: 'function',
    name: 'play_song',
    description: 'Open Spotify and play a song. Pass the song title and, if known, the artist.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What to play, e.g. "Bohemian Rhapsody by Queen".',
        },
      },
      required: ['query'],
    },
  },
];

// ---------------------------------------------------------------------------
// Serial port (optional — works in dry-run mode if SERIAL_PORT is blank)
// ---------------------------------------------------------------------------
let serial = null;

if (SERIAL_PATH) {
  serial = new SerialPort({ path: SERIAL_PATH, baudRate: SERIAL_BAUD }, (err) => {
    if (err) {
      console.error(`[serial] could not open ${SERIAL_PATH}: ${err.message}`);
      console.error('[serial] continuing in dry-run mode (commands will be logged only)');
      serial = null;
    } else {
      console.log(`[serial] open on ${SERIAL_PATH} @ ${SERIAL_BAUD}`);
    }
  });
  if (serial) {
    serial.pipe(new ReadlineParser({ delimiter: '\n' }))
      .on('data', (line) => console.log('[arduino]', line.trim()));
  }
} else {
  console.log('[serial] SERIAL_PORT is blank — running in dry-run mode');
}

// Send a single line like "light:on\n" to the Arduino.
function sendToArduino(device, state) {
  const line = `${device}:${state}\n`;
  if (serial && serial.writable) {
    serial.write(line);
    console.log('[serial] ->', line.trim());
  } else {
    console.log('[dry-run] would send ->', line.trim());
  }
}

// ---------------------------------------------------------------------------
// Weather (Open-Meteo — free, no API key needed)
// ---------------------------------------------------------------------------
// A small slice of the WMO weather codes Open-Meteo returns, mapped to words.
const WEATHER_CODES = {
  0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast',
  45: 'foggy', 48: 'freezing fog', 51: 'light drizzle', 53: 'drizzle',
  55: 'heavy drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 80: 'rain showers',
  81: 'rain showers', 82: 'violent rain showers', 95: 'thunderstorms',
  96: 'thunderstorms with hail', 99: 'thunderstorms with hail',
};

async function getWeather(location) {
  // 1. Turn the place name into coordinates.
  const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1`;
  const geo = await fetch(geoUrl).then((r) => r.json());
  const place = geo.results && geo.results[0];
  if (!place) return { ok: false, error: `Could not find "${location}".` };

  // 2. Ask for the current conditions there.
  const wxUrl = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}` +
    `&longitude=${place.longitude}&current=temperature_2m,weather_code,wind_speed_10m`;
  const wx = await fetch(wxUrl).then((r) => r.json());
  const cur = wx.current;
  if (!cur) return { ok: false, error: 'Weather service did not respond.' };

  return {
    ok: true,
    location: [place.name, place.country].filter(Boolean).join(', '),
    temperature_c: cur.temperature_2m,
    wind_kph: cur.wind_speed_10m,
    description: WEATHER_CODES[cur.weather_code] || 'unknown conditions',
  };
}

// ---------------------------------------------------------------------------
// Spotify (macOS): search the catalog, then play the top hit in the Spotify app
// ---------------------------------------------------------------------------
const SPOTIFY_ID = process.env.SPOTIFY_CLIENT_ID || '';
const SPOTIFY_SECRET = process.env.SPOTIFY_CLIENT_SECRET || '';

// Run a shell command, resolving with stdout (rejects on non-zero exit).
function run(cmd) {
  return new Promise((resolve, reject) => {
    exec(cmd, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

// Get a client-credentials token (good for catalog search; no user login).
async function spotifyToken() {
  const auth = Buffer.from(`${SPOTIFY_ID}:${SPOTIFY_SECRET}`).toString('base64');
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  }).then((r) => r.json());
  return res.access_token;
}

async function playSong(query) {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'Playing Spotify is only wired up for macOS right now.' };
  }

  // With Spotify API credentials we can find the exact track and autoplay it.
  if (SPOTIFY_ID && SPOTIFY_SECRET) {
    try {
      const token = await spotifyToken();
      const url = `https://api.spotify.com/v1/search?type=track&limit=1&q=${encodeURIComponent(query)}`;
      const data = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((r) => r.json());
      const track = data.tracks && data.tracks.items && data.tracks.items[0];
      if (track) {
        const title = `${track.name} — ${track.artists.map((a) => a.name).join(', ')}`;
        // Tell the Spotify desktop app to play this exact track URI.
        await run(`osascript -e 'tell application "Spotify" to play track "${track.uri}"'`);
        console.log('[spotify] playing', title);
        return { ok: true, playing: title };
      }
    } catch (err) {
      console.error('[spotify] API path failed:', err.message);
      // fall through to the open-search fallback below
    }
  }

  // No credentials (or search failed): just open Spotify at the search results.
  try {
    await run(`open "spotify:search:${encodeURIComponent(query)}"`);
    console.log('[spotify] opened search for', query);
    return { ok: true, opened_search: query };
  } catch (err) {
    return { ok: false, error: `Could not open Spotify: ${err.message}` };
  }
}

// ---------------------------------------------------------------------------
// Web server: serves the browser page from /public
// ---------------------------------------------------------------------------
const app = express();
app.use(express.static('public'));
const server = http.createServer(app);

// WebSocket server the browser connects to.
const wss = new WebSocketServer({ server });

wss.on('connection', (browser) => {
  console.log('[browser] connected');

  // One OpenAI connection per browser session.
  const openai = new WebSocket(OPENAI_URL, {
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
  });

  const sendToBrowser = (obj) => {
    if (browser.readyState === WebSocket.OPEN) browser.send(JSON.stringify(obj));
  };
  const sendToOpenAI = (obj) => {
    if (openai.readyState === WebSocket.OPEN) openai.send(JSON.stringify(obj));
  };

  // --- OpenAI connection lifecycle ---
  openai.on('open', () => {
    console.log('[openai] connected, configuring session');
    // GA session shape: type "realtime", audio config nested under audio.input/output.
    sendToOpenAI({
      type: 'session.update',
      session: {
        type: 'realtime',
        instructions: INSTRUCTIONS,
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: SAMPLE_RATE },
            turn_detection: {
              type: 'server_vad',
              threshold: 0.5,
              prefix_padding_ms: 300,
              silence_duration_ms: 600,
            },
          },
          output: {
            format: { type: 'audio/pcm', rate: SAMPLE_RATE },
            voice: VOICE,
          },
        },
        tools: TOOLS,
        tool_choice: 'auto',
      },
    });
  });

  openai.on('message', (raw) => {
    let evt;
    try { evt = JSON.parse(raw.toString()); } catch { return; }

    switch (evt.type) {
      case 'session.updated':
        sendToBrowser({ type: 'status', status: 'ready' });
        console.log('[openai] session ready');
        break;

      // Audio coming back from the model. GA name is response.output_audio.delta;
      // the older name response.audio.delta is handled too just in case.
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        sendToBrowser({ type: 'audio', audio: evt.delta });
        break;

      // What the assistant is saying, as text (for the on-screen log).
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        sendToBrowser({ type: 'assistant_text', delta: evt.delta });
        break;

      // What the user said.
      case 'conversation.item.input_audio_transcription.completed':
        sendToBrowser({ type: 'user_text', text: evt.transcript });
        break;

      // The user started talking — interrupt playback (barge-in).
      case 'input_audio_buffer.speech_started':
        sendToBrowser({ type: 'clear' });
        break;

      // *** The important one: the model wants to call our tool. ***
      case 'response.function_call_arguments.done':
        handleToolCall(evt);
        break;

      case 'error':
        console.error('[openai] error:', JSON.stringify(evt.error));
        sendToBrowser({ type: 'status', status: 'error', message: evt.error?.message });
        break;
    }
  });

  // Execute a tool call, then hand the result back so the model can confirm.
  async function handleToolCall(evt) {
    let args = {};
    try { args = JSON.parse(evt.arguments || '{}'); } catch {}
    console.log('[tool]', evt.name, args);

    let result = { ok: false, error: 'unknown tool' };

    if (evt.name === 'set_device' && args.device && args.state) {
      sendToArduino(args.device, args.state);
      result = { ok: true, device: args.device, state: args.state };
      sendToBrowser({ type: 'tool', device: args.device, state: args.state });

    } else if (evt.name === 'get_weather' && args.location) {
      try {
        result = await getWeather(args.location);
      } catch (err) {
        result = { ok: false, error: `Weather lookup failed: ${err.message}` };
      }
      if (result.ok) {
        sendToBrowser({
          type: 'info', label: 'weather',
          text: `${result.location}: ${result.temperature_c}°C, ${result.description}`,
        });
      }

    } else if (evt.name === 'play_song' && args.query) {
      try {
        result = await playSong(args.query);
      } catch (err) {
        result = { ok: false, error: `Spotify failed: ${err.message}` };
      }
      if (result.ok) {
        sendToBrowser({
          type: 'info', label: 'spotify',
          text: result.playing || `searching "${result.opened_search}"`,
        });
      }
    }

    // Return the tool output, then ask the model to continue (it will speak).
    sendToOpenAI({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: evt.call_id,
        output: JSON.stringify(result),
      },
    });
    sendToOpenAI({ type: 'response.create' });
  }

  openai.on('close', () => {
    console.log('[openai] closed');
    if (browser.readyState === WebSocket.OPEN) browser.close();
  });
  openai.on('error', (err) => console.error('[openai] socket error:', err.message));

  // --- Browser -> server messages ---
  browser.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'audio') {
      // Mic audio chunk (base64 PCM16). With server VAD, no manual commit needed.
      sendToOpenAI({ type: 'input_audio_buffer.append', audio: msg.audio });
    }
  });

  browser.on('close', () => {
    console.log('[browser] disconnected');
    if (openai.readyState === WebSocket.OPEN) openai.close();
  });
});

server.listen(PORT, () => {
  console.log(`\nOpen http://localhost:${PORT} and click Start.\n`);
});
