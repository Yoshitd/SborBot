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
You are a home-automation voice assistant wired to an Arduino Uno.
You can switch physical devices on and off by calling the set_device tool.
Available devices: "light", "fan", "led".
When the user asks to turn something on or off, call the tool, then confirm
in one short spoken sentence. Keep replies brief and friendly. If the user
asks for a device you do not have, say so plainly.
`.trim();

// The tool the model can call. Keep parameters tight (enums) so the model
// can't invent a device or state that the Arduino doesn't understand.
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
  function handleToolCall(evt) {
    let args = {};
    try { args = JSON.parse(evt.arguments || '{}'); } catch {}
    console.log('[tool]', evt.name, args);

    let result = { ok: false, error: 'unknown tool' };
    if (evt.name === 'set_device' && args.device && args.state) {
      sendToArduino(args.device, args.state);
      result = { ok: true, device: args.device, state: args.state };
      sendToBrowser({ type: 'tool', device: args.device, state: args.state });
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
