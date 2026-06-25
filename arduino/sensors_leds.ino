// sensors_leds.ino  (Arduino Nano)
//
// Reads a DHT22 (temp/humidity) and an HC-SR04 (distance), prints them over
// serial every 2s, and switches three LEDs on command.
//
// Serial is two-way, 115200 baud:
//   - In  : "red:on", "green:off", "blue:on", or "read" (force a reading now)
//   - Out : "temp:23.4,hum:45.2,dist:32.1"   and   "ok red on"
//
// ---------------------------------------------------------------------------
// WIRING
//
//   DHT22  (run it on 3.3V, NOT 5V)
//     VCC  -> 3.3V
//     DATA -> D2   + 10k pull-up resistor between DATA and VCC  (mandatory)
//     GND  -> GND
//
//   HC-SR04 (needs 5V)
//     VCC  -> 5V
//     TRIG -> D9
//     ECHO -> D10  via voltage divider: 1k in series from ECHO, then 2k to GND
//             (ECHO outputs 5V; the divider drops it to ~3.3V to protect the pin)
//     GND  -> GND
//
//   LEDs (220 ohm resistor in series with each)
//     Red   anode -> D5,  cathode -> GND
//     Green anode -> D6,  cathode -> GND
//     Blue  anode -> D7,  cathode -> GND
//
// LIBRARY: install "DHT sensor library" by Adafruit
//          (it will also pull in "Adafruit Unified Sensor")
// ---------------------------------------------------------------------------

#include <DHT.h>

#define DHTPIN  2
#define DHTTYPE DHT22
DHT dht(DHTPIN, DHTTYPE);

const int TRIG = 9;
const int ECHO = 10;

const int PIN_RED   = 5;
const int PIN_GREEN = 6;
const int PIN_BLUE  = 7;

const unsigned long READ_INTERVAL = 2000;  // DHT22 can't be polled faster than ~2s
unsigned long lastRead = 0;

String buffer = "";

void setup() {
  Serial.begin(115200);

  dht.begin();

  pinMode(TRIG, OUTPUT);
  pinMode(ECHO, INPUT);
  digitalWrite(TRIG, LOW);

  pinMode(PIN_RED, OUTPUT);
  pinMode(PIN_GREEN, OUTPUT);
  pinMode(PIN_BLUE, OUTPUT);
  digitalWrite(PIN_RED, LOW);
  digitalWrite(PIN_GREEN, LOW);
  digitalWrite(PIN_BLUE, LOW);

  Serial.println("ready");
}

void loop() {
  // Handle incoming serial commands as soon as they arrive.
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n') {
      handleLine(buffer);
      buffer = "";
    } else if (c != '\r') {
      buffer += c;
    }
  }

  // Periodic sensor reading.
  if (millis() - lastRead >= READ_INTERVAL) {
    lastRead = millis();
    printReading();
  }
}

// Distance in cm, or -1 if nothing came back (out of range / no echo).
float readDistanceCm() {
  digitalWrite(TRIG, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG, LOW);

  // 30 ms timeout ~= 5 m max range; prevents the call from blocking forever.
  unsigned long duration = pulseIn(ECHO, HIGH, 30000UL);
  if (duration == 0) return -1.0;

  // speed of sound ~343 m/s -> 0.0343 cm/us, divided by 2 for the round trip.
  return (duration * 0.0343) / 2.0;
}

void printReading() {
  float temp = dht.readTemperature();   // Celsius
  float hum  = dht.readHumidity();
  float dist = readDistanceCm();

  // DHT reads occasionally fail; report NaN as -1 so the line still parses.
  if (isnan(temp)) temp = -1.0;
  if (isnan(hum))  hum  = -1.0;

  Serial.print("temp:");  Serial.print(temp, 1);
  Serial.print(",hum:");  Serial.print(hum, 1);
  Serial.print(",dist:"); Serial.println(dist, 1);
}

void handleLine(String line) {
  line.trim();
  if (line.length() == 0) return;

  // "read" -> force an immediate sensor reading.
  if (line == "read") {
    printReading();
    return;
  }

  // Otherwise expect "device:state".
  int sep = line.indexOf(':');
  if (sep < 0) return;

  String device = line.substring(0, sep);
  String state  = line.substring(sep + 1);
  int value = (state == "on") ? HIGH : LOW;

  int pin = -1;
  if (device == "red")        pin = PIN_RED;
  else if (device == "green") pin = PIN_GREEN;
  else if (device == "blue")  pin = PIN_BLUE;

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
