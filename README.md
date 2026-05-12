Three Survival - minimal mobile demo

Features:
- Three.js + cannon-es physics
- Day/night cycle (day: gather, night: monsters)
- Simple base building (place blocks)

Run:
1. Open `index.html` in a mobile browser or desktop browser (serve with a static server for module imports).
2. Tap/click during day to gather items. Use `Xây` to build a block if you have inventory.

Notes:
- This is a minimal scaffold. Extend with animations, sound, UI, and better AI.

Vite setup (recommended)

1. Install dependencies and run dev server:

```bash
npm install
npm run dev
```

2. Open the shown local network address on your mobile device to test on phone.

The project now imports `three` and `cannon-es` from node_modules for faster local development with Vite.
