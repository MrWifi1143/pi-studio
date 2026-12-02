#!/usr/bin/env node
// Headless Pi Studio (no desktop window), for a home server.
//   node server.js           run the server (env: PI_STUDIO_PORT, PI_STUDIO_BIND, PI_STUDIO_DATA, PI_STUDIO_WORKSPACE)
//   node server.js pair      print a new pairing code from the running server
//   node server.js status    show agents, paired devices, and model server health
//   node server.js add-computer <address> <code> [name]   pair a PC running the Pi Studio agent
const path = require("path");
const os = require("os");
const cmd = process.argv[2];

if (cmd === "pair" || cmd === "status" || cmd === "add-computer") {
  const net = require("net");
  const dataDir = process.env.PI_STUDIO_DATA || path.join(os.homedir(), ".config", "pi-studio");
  const long = path.join(dataDir, "control.sock");
  const sock = long.length < 100 ? long : path.join(os.tmpdir(), `pi-studio-${require("crypto").createHash("sha256").update(dataDir).digest("hex").slice(0, 10)}.sock`);
  const c = net.connect(sock, () => c.write(cmd === "add-computer" ? `addnode ${process.argv.slice(3).join(" ")}` : cmd));
  c.on("data", (d) => process.stdout.write(d));
  c.on("end", () => process.exit(0));
  c.on("error", (e) => { console.error(`Pi Studio doesn't seem to be running (${e.code}). Start it with: node server.js`); process.exit(1); });
} else if (cmd === "-h" || cmd === "--help") {
  console.log("Usage: node server.js [pair|status]");
} else {
  require("./main.js");
}
