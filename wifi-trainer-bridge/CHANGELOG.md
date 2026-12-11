## 2.0.4
- Expose trainer readiness after WFTNP discovery so virtual shifting waits for the Wi-Fi trainer.

## 2.0.3
- Do not intercept addon-owned `terra.ble.request` (`__terraOwner`) calls (fixes Zwift Ride Pair controller returning KICKR Wi-Fi instead of opening the chooser)

## 2.0.2
- Fix auto-pair 10s stall and speed up WFTNP reconnect

## 2.0.1
- Stand down during rowing sessions

## 2.0.0
- Fix post-ride E111 latch and hold re-acquire for the Kickr session-release window
- Exclude Kickr Bluetooth identity from auto-pair while in Wi-Fi mode
- Expose heart rate and zwiftMeasurement services on the mock trainer
- Add clean WFTNP session teardown, port 36866 primary, and 2AD9 ack shaping
