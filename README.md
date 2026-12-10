# Mill Guide

Standalone app for the LittleMachineShop **4190 HiTorque Deluxe Mini Mill**. It is separate from BIMS.
It reads the mill's Bluetooth DRO, shows the live tool position on top of a DXF and tells you which
handwheel to turn and how far (for example *MOVE RIGHT 12.40 mm* or *CUT AWAY 3.00 mm*). It also
plans an efficient cutting order. The same app has a path to running the mill automatically once
stepper motors are fitted to X and Y.

## Run

```
start.bat          (or: npm start)  →  http://localhost:8484  in Chrome or Edge
npm test           geometry / planner / guidance / DRO-parser tests
```

No dependencies. The app needs Chrome or Edge on desktop because it uses Web Serial and Web Bluetooth.

## On an Android tablet

The app works on a 7–10″ Android tablet.

- In landscape, the menu is behind ☰. Pinch to zoom, drag to pan, and double-tap to fit the drawing.
- The on-screen jog pad works with the simulator and with GRBL.
- ☀ keeps the screen on and ⛶ switches to full screen.
- The last DXF you opened reopens automatically.

Requirements:

1. **Chrome for Android 137 or newer.** That version added Web Serial over Classic Bluetooth, which the HC-06 DRO needs.
2. **The app must be served over https.** Android Chrome blocks Bluetooth on plain-http pages. GitHub Pages works, and so does any https host.
3. Pair **HC-06** (PIN 1234) in Android Bluetooth settings.
4. **Close the LMS/TouchDRO app.** Only one app can hold the DRO connection at a time.
5. Open the page, then use Chrome's menu → **Add to Home screen / Install app**. After that it opens full screen and works offline.

A USB GRBL board can't be used from the tablet, because Android Chrome only does serial over Bluetooth.
To drive steppers from the tablet, give GRBL a Bluetooth serial module (HC-05/06), or use the PC.

## Connecting the 4190 DRO

The factory DRO talks through an **HC-06** Bluetooth module. That is Classic Bluetooth serial using the
TouchDRO protocol, not BLE.

1. Open Windows **Settings → Bluetooth → Add device** and pair **HC-06** (PIN `1234`).
2. Windows creates two "Standard Serial over Bluetooth link" COM ports.
3. In the app, click **Connect DRO** and pick the *outgoing* COM port. If no numbers show up, try the other port.
4. Expand **DRO calibration & raw data** to see the incoming bytes.
   - Counts default to 196.85 counts/mm (0.0002″ scales).
   - To calibrate, click **Mark start**, move an axis a known distance (for example against a 1-2-3 block), enter that distance and click **Apply**.
   - Use **Invert** on any axis that counts backwards.

If your tablet runs the newer SIEG DRO app and the raw data doesn't look like `x123;y456;z789;`,
copy a few lines from the raw view. The parser (`DroParser` in `js/sources.js`) is easy to extend.

## Using it

1. **Simulator** lets you try everything without the mill. Arrow keys move X/Y (Shift = 0.1 mm, Ctrl = 10 mm) and PgUp/PgDn move Z.
2. **Open a DXF**: ASCII DXF with LINE, ARC, CIRCLE, LWPOLYLINE/POLYLINE (including bulges), ELLIPSE and POINT entities.
   - POINTs become drill holes.
   - Loose lines that touch end to end are joined into contours.
   - Explode blocks before exporting.
3. **Work zero**: put the tool on the drawing's 0,0 point and zero. You can also use the edge-finder option.
4. **Cut settings**: tool diameter, tool side, depth per pass and safe Z.
   - With *Auto* tool side, the tool runs outside the part outline and inside holes.
   - Conventional milling is the default because it suits the backlash in a manual mill.
5. Follow the bottom banner. Steps move on automatically when you reach the target. Z steps need **Space** if Z isn't being read.
   - Diagonals and arcs are broken into small one-axis steps (the *Curve step* setting).
   - The banner warns you when you drift off the line.

**Direction words:** by default they describe the **tool's motion relative to the part**. RIGHT means X+.
Switch *Directions as* to **Table moves** if you'd rather think in terms of the table, which moves the opposite way.

## How the path planning works (`js/planner.js`)

- Features inside a contour are always cut before that contour, so the part never comes loose early.
- The next feature is chosen by the cheapest move:
  - On a manual mill, cost = |ΔX| + |ΔY|, because you turn one handwheel at a time.
  - On CNC, cost is the straight-line distance.
- Closed contours start at whichever point is closest. Open paths can be cut from either end.
- A 2-opt pass then reorders the whole tour. On the sample part this cut positioning travel by about 30%.
- Manual positioning moves are split into one-axis dog-legs, longest axis first.

## Stepper automation path

`GrblController` in `js/sources.js` is already wired up:

- **Connect GRBL** opens a GRBL board over USB.
- Live machine position comes from GRBL's status reports. Jogging works with the arrow keys.
- **Run job** sets G54 to your work zero and streams the planned G-code line by line.
- **Hold**, **Resume** and **Stop** are available (Esc = feed hold). **Export G-code** saves an `.nc` file.

Recommended hardware:

- Closed-loop NEMA 23 steppers (for example the StepperOnline CL57T plus motor with encoder) on X and Y.
- A GRBL board such as an Arduino with a CNC shield, or a 32-bit grblHAL board.

The drivers close the loop on the encoders. **Keep the DRO connected while GRBL runs.** The app then
shows *DRO vs GRBL* drift and flags lost steps, because the scales measure the table itself.

A board that reports encoder positions over BLE or serial can feed the same path. Send
`X:1.234 Y:5.678 Z:0\n` over Nordic UART (**BLE** button) or as serial text. See `BleDroSource`.

## Files

| | |
|---|---|
| `index.html` | layout and styles |
| `js/app.js` | UI, canvas, work coordinates, auto-advance, GRBL run |
| `js/geometry.js` | DXF parser, arc/bulge sampling, chaining, tool-radius offset |
| `js/planner.js` | feature ordering, steps, G-code |
| `js/guidance.js` | position + step → instruction |
| `js/sources.js` | Simulator, Bluetooth-serial DRO, BLE DRO, GRBL |
| `samples/test-part.dxf` | demo part |

## Known limits

- Tool-radius offset bevels very sharp corners and skips features that are too small for the tool. There is no pocket clearing yet: only the outline of each feature is cut.
- SPLINEs are approximated from their points. Export them as polylines.
- Bluetooth DRO data was tested against the TouchDRO format spec, not yet on the real mill.
