# Arduino IDE requirements

Sketch: `sensors_leds.ino`
Board:  Arduino Nano (ATmega328P)
Baud:   115200

## Libraries (Tools → Manage Libraries)
- **DHT sensor library** by Adafruit
- **Adafruit Unified Sensor** by Adafruit — installed automatically as a
  dependency of the DHT library; accept "Install all" when prompted.

## Board package (Tools → Board → Boards Manager)
- **Arduino AVR Boards** (includes Arduino Nano)

## Upload settings
- Tools → Board → Arduino Nano
- Tools → Port → your Nano's port (e.g. /dev/cu.usbserial-XXXX on macOS)
- If upload fails with a sync/avrdude error (common on Nano clones):
  Tools → Processor → "ATmega328P (Old Bootloader)"

## Notes
- The HC-SR04 and the LEDs need no library — they use built-in
  pinMode / digitalWrite / pulseIn.
- Hardware reminders baked into the sketch header:
  - DHT22 runs on 3.3V with a mandatory 10k pull-up on the data line.
  - HC-SR04 ECHO is 5V; use the 1k/2k voltage divider into D10.
