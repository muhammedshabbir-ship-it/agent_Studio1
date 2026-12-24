#!/usr/bin/env node
// Owner signing tool. Run it on a SEPARATE device from the machine that runs the vault service
// (your phone with Termux, or a second laptop). Zero dependencies.
//
//   node owner-sign.js keygen            makes owner-private.pem here and prints OWNER_PUBLIC_KEY for the service
//   node owner-sign.js sign <fingerprint>   prints the signature to paste into the app's Approve box
//
// Why: the service only releases a payment when it carries your signature over that payment's exact fingerprint
// (payee, amount, reference, expiry). A hacked terminal or a tricked agent cannot produce it.
"use strict";
const crypto = require("crypto"), fs = require("fs"), readline = require("readline");
const FILE = process.env.OWNER_KEY_FILE || "owner-private.pem", [cmd, arg] = process.argv.slice(2);
if (cmd === "keygen") {
  if (fs.existsSync(FILE)) { console.error(`${FILE} already exists. Move it first if you really want a new key.`); process.exit(1); }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(FILE, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  console.log(`Private key saved to ${FILE}. Keep it on this device only. Back it up somewhere safe and offline.\n\nPut this on the vault service:\nOWNER_PUBLIC_KEY=${publicKey.export({ type: "spki", format: "der" }).toString("base64")}`);
} else if (cmd === "sign") {
  if (!/^[0-9a-f]{64}$/.test(arg || "")) { console.error("Give the 64-character fingerprint shown in the app, for example: node owner-sign.js sign 3fa9…"); process.exit(1); }
  const key = crypto.createPrivateKey(fs.readFileSync(FILE));
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  rl.question(`Fingerprint ${arg.slice(0, 16)}…\nDid you read the plain-language summary in the app and does it match what you intend to pay? (yes/no) `, a => {
    rl.close(); if (a.trim().toLowerCase() !== "yes") { console.error("Not signed."); process.exit(1); }
    console.log(crypto.sign(null, Buffer.from(arg), key).toString("base64"));
  });
} else { console.error("Usage: node owner-sign.js keygen | sign <fingerprint>"); process.exit(1); }
