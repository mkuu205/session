
const { makeid } = require('./id');
const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const crypto = require('crypto');
const QRCode = require('qrcode');

const connectDB = require('./db');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  Browsers,
  delay,
  makeCacheableSignalKeyStore,
  jidNormalizedUser
} = require('@whiskeysockets/baileys');

const router = express.Router();

const tempDir = path.join(__dirname, 'temp');
const logger = pino({ level: 'silent' });

fs.mkdirSync(tempDir, { recursive: true });

function removeFile(folder) {
  try {
    fs.rmSync(folder, { recursive: true, force: true });
  } catch (error) {
    console.error('[ERROR] Cleanup:', error.message);
  }
}

router.get('/', async (req, res) => {
  const id = makeid();
  const sessionPath = path.join(tempDir, id);

  fs.mkdirSync(sessionPath, { recursive: true });

  const sessionId = crypto.randomBytes(16).toString('hex');
  const shortSession = `kish_${sessionId}`;

  let activeSocket = null;
  let socketNumber = 0;
  let finished = false;
  let sessionDeliveryStarted = false;
  let sessionDelivered = false;
  let restartScheduled = false;

  let saveQueue = Promise.resolve();
  let saveError = null;

  // Serialize credential writes.
  function queueCredentialSave(saveCreds) {
    saveQueue = saveQueue
      .then(async () => {
        await saveCreds();
        saveError = null;
      })
      .catch(error => {
        saveError = error;
        console.error('[ERROR] Credential save:', error.message);
      });

    return saveQueue;
  }

  // Send messages with retries.
  async function sendMessage(client, recipient, content, options = {}) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const result = await client.sendMessage(
          recipient,
          content,
          options
        );

        if (!result?.key?.id) {
          throw new Error('WhatsApp returned no message ID.');
        }

        return result;

      } catch (error) {
        console.error(
          `[ERROR] Message delivery attempt ${attempt}/3:`,
          error.message
        );

        if (attempt === 3) throw error;

        await delay(3000);
      }
    }

    throw new Error('Message delivery failed.');
  }

  // Save and deliver the session.
  async function deliverSession(client, saveCreds) {
    if (finished || sessionDelivered || sessionDeliveryStarted) {
      return;
    }

    sessionDeliveryStarted = true;

    try {
      await saveQueue;
      await queueCredentialSave(saveCreds);

      if (saveError) throw saveError;

      const credsPath = path.join(sessionPath, 'creds.json');

      if (!fs.existsSync(credsPath)) {
        throw new Error('Credentials file not found.');
      }

      const raw = fs.readFileSync(credsPath, 'utf8');

      if (!raw.trim()) {
        throw new Error('Credentials file is empty.');
      }

      const sessionData = JSON.parse(raw);

      if (!sessionData.registered || !sessionData.me?.id) {
        throw new Error('WhatsApp authentication is incomplete.');
      }

      const db = await connectDB();

      await db.collection('sessions').updateOne(
        { id: sessionId },
        {
          $setOnInsert: {
            id: sessionId,
            session: sessionData,
            createdAt: new Date()
          }
        },
        { upsert: true }
      );

      console.log('[SESSION] Saved to MongoDB.');

      const rawRecipient = client.user?.id;

      if (!rawRecipient) {
        throw new Error('WhatsApp user ID unavailable.');
      }

      const recipient = jidNormalizedUser(rawRecipient);

      if (!recipient) {
        throw new Error('Could not normalize WhatsApp recipient.');
      }

      // Send session ID first.
      const sessionMessage = await sendMessage(
        client,
        recipient,
        { text: shortSession }
      );

      // Send instructions.
      await sendMessage(
        client,
        recipient,
        {
          text:
            'Kish-MD has been linked to your WhatsApp account!\n\n' +
            'Do NOT share this session ID with anyone.\n\n' +
            'Paste it in SESSION during deploy.\n\n' +
            `Example:\nSESSION=${shortSession}`
        },
        { quoted: sessionMessage }
      );

      sessionDelivered = true;
      finished = true;

      console.log('[SESSION] Sent successfully.');

      // Give WhatsApp time to process outgoing messages.
      await delay(5000);

      try {
        client.ws.close();
      } catch (error) {
        console.error('[ERROR] Socket close:', error.message);
      }

      await saveQueue;
      await delay(1000);

      removeFile(sessionPath);

    } catch (error) {
      console.error('[ERROR] Session delivery:', error.message);

      sessionDeliveryStarted = false;

      if (!finished) {
        console.log('[SESSION] Authentication files preserved for retry.');
      }
    }
  }

  // Reconnect after temporary disconnections.
  function scheduleRestart(reason) {
    if (finished || restartScheduled) return;

    restartScheduled = true;

    setTimeout(async () => {
      restartScheduled = false;

      if (finished) return;

      try {
        await saveQueue;
        await startSocket();
      } catch (error) {
        console.error('[ERROR] Reconnection:', error.message);
        scheduleRestart('Reconnection failed');
      }
    }, 3000);
  }

  async function startSocket() {
    if (finished) return;

    socketNumber++;

    const currentNumber = socketNumber;

    try {
      const { state, saveCreds } =
        await useMultiFileAuthState(sessionPath);

      const client = makeWASocket({
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger)
        },

        logger,
        browser: Browsers.windows('Chrome'),

        printQRInTerminal: false,
        markOnlineOnConnect: false,

        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 30000
      });

      activeSocket = client;

      let socketClosed = false;
      let qrDisplayed = false;

      client.ev.on('creds.update', () => {
        void queueCredentialSave(saveCreds);
      });

      client.ev.on('connection.update', update => {
        handleConnectionUpdate(update).catch(error => {
          console.error('[ERROR] Connection event:', error.message);
        });
      });

      async function handleConnectionUpdate(update) {
        if (finished || activeSocket !== client) return;

        const { connection, qr, lastDisconnect } = update;

        // Display QR code.
        if (qr && !qrDisplayed && !res.headersSent) {
          qrDisplayed = true;

          const qrImage = await QRCode.toDataURL(qr);

          if (!res.headersSent && !res.destroyed) {
            res.send(`
<!DOCTYPE html>
<html>
<head>
<title>Kish-MD | QR CODE</title>
<meta name="viewport" content="width=device-width, initial-scale=1.0">

<style>
* { box-sizing: border-box; }

body {
display:flex;
justify-content:center;
align-items:center;
min-height:100vh;
margin:0;
background:#000;
font-family:Arial,sans-serif;
color:#fff;
text-align:center;
padding:20px;
}

.container {
max-width:600px;
width:100%;
}

.qr-box {
background:white;
padding:15px;
border-radius:20px;
width:300px;
height:300px;
margin:auto;
box-shadow:
0 0 0 10px rgba(255,255,255,0.1),
0 0 0 20px rgba(255,255,255,0.05),
0 0 30px rgba(255,255,255,0.2);
}

.qr-box img {
width:100%;
height:100%;
}

h1 {
font-size:28px;
margin-bottom:15px;
font-weight:800;
}

p { color:#ccc; }

.back-btn {
display:inline-block;
margin-top:20px;
padding:12px 25px;
background:linear-gradient(135deg,#6e48aa,#9d50bb);
color:white;
text-decoration:none;
border-radius:30px;
font-weight:bold;
}
</style>
</head>

<body>
<div class="container">
<h1>Kish-MD QR CODE</h1>

<div class="qr-box">
<img src="${qrImage}" alt="WhatsApp QR Code">
</div>

<p>Scan this QR code with WhatsApp to connect</p>

<a href="./" class="back-btn">Back</a>
</div>
</body>
</html>
`);

            console.log('[QR] QR code generated.');
          }
        }

        if (connection === 'connecting') {
          console.log(`[SOCKET] Connecting #${currentNumber}`);
        }

        // Successfully connected.
        if (connection === 'open') {
          console.log('[SOCKET] Connected successfully.');

          await queueCredentialSave(saveCreds);

          if (saveError) throw saveError;

          if (!sessionDelivered) {
            await deliverSession(client, saveCreds);
          }
        }

        // Handle disconnection.
        if (connection === 'close') {
          if (socketClosed || finished) return;

          socketClosed = true;

          const code =
            lastDisconnect?.error?.output?.statusCode ||
            lastDisconnect?.error?.statusCode;

          if (code === 401) {
            console.error('[ERROR] WhatsApp logged out.');

            finished = true;
            removeFile(sessionPath);

            if (!res.headersSent && !res.destroyed) {
              res.status(401).json({
                error: 'WhatsApp logged out. Please scan again.'
              });
            }

            return;
          }

          if (code === 440) {
            console.error('[ERROR] WhatsApp session replaced.');
          }

          if (code === 515) {
            console.log('[SOCKET] Restart required. Reconnecting.');
          }

          scheduleRestart(`Connection closed: ${code || 'unknown'}`);
        }
      }

    } catch (error) {
      console.error('[ERROR] Socket:', error.message);

      if (
        !res.headersSent &&
        !res.destroyed &&
        currentNumber === 1
      ) {
        res.status(503).json({
          error: 'WhatsApp connection could not be started.'
        });
      }

      if (!finished) {
        scheduleRestart('Socket initialization failed');
      }
    }
  }

  await startSocket();
});

module.exports = router;
