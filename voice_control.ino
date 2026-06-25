// voice_control.ino
// Reads lines like "light:on" or "fan:off" over serial and switches pins.
//
// Wiring map (change pins to suit your build):
//   light -> pin 13  (the Uno's built-in LED — works with ZERO wiring, great for testing)
//   fan   -> pin 12
//   led   -> pin 11
//
// For a real lamp/fan use a relay module or a transistor on these pins —
// never drive mains or a motor straight from an Arduino pin.

const int PIN_LIGHT = 13;
const int PIN_FAN   = 12;
const int PIN_LED   = 11;

String buffer = "";

void setup() {
  Serial.begin(115200);
  pinMode(PIN_LIGHT, OUTPUT);
  pinMode(PIN_FAN, OUTPUT);
  pinMode(PIN_LED, OUTPUT);
  digitalWrite(PIN_LIGHT, LOW);
  digitalWrite(PIN_FAN, LOW);
  digitalWrite(PIN_LED, LOW);
  Serial.println("ready");
}

void loop() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n') {
      handleLine(buffer);
      buffer = "";
    } else if (c != '\r') {
      buffer += c;
    }
  }
}

void handleLine(String line) {
  line.trim();
  int sep = line.indexOf(':');
  if (sep < 0) return;

  String device = line.substring(0, sep);
  String state  = line.substring(sep + 1);
  int value = (state == "on") ? HIGH : LOW;

  int pin = -1;
  if (device == "light")    pin = PIN_LIGHT;
  else if (device == "fan") pin = PIN_FAN;
  else if (device == "led") pin = PIN_LED;

  if (pin >= 0) {
    digitalWrite(pin, value);
    Serial.print("ok ");
    Serial.print(device);
    Serial.print(" ");
    Serial.println(state);
  } else {
    Serial.print("unknown device: ");
    Serial.println(device);
  }
}
