
const { makeid } = require('./id');
const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const crypto = require('crypto');

const connectDB = require('./db');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  Browsers,
  delay,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const router = express.Router();

const tempDir = path.join(__dirname, 'temp');
const logger = pino({ level: 'silent' });

fs.mkdirSync(tempDir, { recursive: true });

function removeFile(folder) {
  try {
    if (fs.existsSync(folder)) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  } catch (error) {
    console.error('[CLEANUP ERROR]', error.message);
  }
}

router.get('/', async (req, res) => {
  const id = makeid();
  const sessionPath = path.join(tempDir, id);

  const num = String(req.query.number || '').replace(/\D/g, '');

  if (!num) {
    return res.status(400).json({
      error: 'Missing number. Example: ?number=254712345678'
    });
  }

  if (num.length < 10 || num.length > 15) {
    return res.status(400).json({
      error: 'Invalid phone number. Use country code without +.'
    });
  }

  fs.mkdirSync(sessionPath, { recursive: true });

  const sessionId = crypto.randomBytes(16).toString('hex');
  const shortSession = `kish_${sessionId}`;

  let activeSocket = null;
  let socketNumber = 0;

  let finished = false;
  let pairingCodeSent = false;
  let sessionDeliveryStarted = false;
  let sessionDelivered = false;
  let restartScheduled = false;

  let saveQueue = Promise.resolve();
  let saveError = null;

  function queueCredentialSave(saveCreds) {
    saveQueue = saveQueue
      .then(async () => {
        await saveCreds();
        saveError = null;
      })
      .catch(error => {
        saveError = error;
        console.error('[AUTH SAVE ERROR]', error);
      });

    return saveQueue;
  }

  async function deliverSession(client, saveCreds) {
    if (finished || sessionDelivered || sessionDeliveryStarted) return;

    sessionDeliveryStarted = true;

    try {
      console.log('[SESSION] Preparing session...');

      // Wait for all pending credential writes.
      await saveQueue;
      await saveCreds();

      if (saveError) {
        throw saveError;
      }

      const credsPath = path.join(sessionPath, 'creds.json');

      if (!fs.existsSync(credsPath)) {
        throw new Error('creds.json was not created.');
      }

      const raw = fs.readFileSync(credsPath, 'utf8');

      if (!raw.trim()) {
        throw new Error('creds.json is empty.');
      }

      const sessionData = JSON.parse(raw);

      if (!sessionData.registered || !sessionData.me?.id) {
        throw new Error('WhatsApp authentication is not fully registered.');
      }

      console.log('[SESSION] Credentials verified.');

      const db = await connectDB();

      // Save once, even if message delivery needs to be retried.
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

      const recipient = client.user?.id;

      if (!recipient) {
        throw new Error('WhatsApp recipient ID is unavailable.');
      }

      // Send the session ID.
      let sessionMessage;

      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          sessionMessage = await client.sendMessage(recipient, {
            text: shortSession
          });
          break;
        } catch (error) {
          console.error(
            `[MESSAGE] Attempt ${attempt} failed:`,
            error.message
          );

          if (attempt === 3) throw error;

          await delay(2000);
        }
      }

      // Send the instructions.
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await client.sendMessage(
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

          break;
        } catch (error) {
          console.error(
            `[CONFIRMATION] Attempt ${attempt} failed:`,
            error.message
          );

          if (attempt === 3) throw error;

          await delay(2000);
        }
      }

      sessionDelivered = true;
      finished = true;

      console.log('[SUCCESS] Session delivered:', shortSession);

      await delay(1500);

      try {
        client.ws.close();
      } catch (error) {
        console.log('[SOCKET CLOSE]', error.message);
      }

      await saveQueue;
      await delay(1000);

      removeFile(sessionPath);

    } catch (error) {
      console.error('[SESSION DELIVERY ERROR]', error);

      // Permit another successful connection to retry delivery.
      sessionDeliveryStarted = false;

      if (!finished) {
        console.log('[SESSION] Will retry after reconnection.');
      }
    }
  }

  function scheduleRestart(reason) {
    if (finished || restartScheduled) return;

    restartScheduled = true;

    console.log('[RECONNECT] Scheduling restart:', reason);

    setTimeout(async () => {
      restartScheduled = false;

      if (finished) return;

      try {
        await saveQueue;

        if (saveError) {
          console.error(
            '[RECONNECT] Credential save previously failed:',
            saveError.message
          );
        }

        await startSocket();
      } catch (error) {
        console.error('[RECONNECT ERROR]', error);
        scheduleRestart('Restart attempt failed');
      }
    }, 2000);
  }

  async function startSocket() {
    if (finished) return;

    socketNumber++;

    const currentNumber = socketNumber;

    console.log(`[SOCKET] Starting socket #${currentNumber}`);

    try {
      const { state, saveCreds } =
        await useMultiFileAuthState(sessionPath);

      console.log('[AUTH] Registered:', state.creds.registered);
      console.log('[AUTH] Identity:', Boolean(state.creds.me?.id));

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
      let pairingRequestStarted = false;

      // Serialize credential writes to prevent overlapping file operations.
      client.ev.on('creds.update', () => {
        void queueCredentialSave(saveCreds);
      });

      client.ev.on('connection.update', update => {
        void handleConnectionUpdate(update);
      });

      async function handleConnectionUpdate(update) {
        if (finished || activeSocket !== client) return;

        const { connection, qr, lastDisconnect } = update;

        console.log('[CONNECTION UPDATE]', {
          socket: currentNumber,
          connection,
          qrReceived: Boolean(qr)
        });

        // IMPORTANT:
        // Pairing-code request must wait for the QR event.
        // Baileys emits this event after the socket is ready.
        if (
          qr &&
          !state.creds.registered &&
          !pairingCodeSent &&
          !pairingRequestStarted
        ) {
          pairingRequestStarted = true;

          try {
            console.log('[PAIRING] QR event received. Requesting code...');

            const code = await client.requestPairingCode(
              num,
              'KISHTECH'
            );

            pairingCodeSent = true;

            console.log('[PAIRING] Code generated successfully.');

            if (!res.headersSent && !res.destroyed) {
              res.json({ code });
            }

          } catch (error) {
            console.error('[PAIRING CODE ERROR]', {
              message: error.message,
              statusCode: error.output?.statusCode
            });

            pairingRequestStarted = false;

            // Do not delete authentication files on a temporary error.
            // If the socket is closed, its close event will restart it.
            if (error.output?.statusCode === 428) {
              console.log(
                '[PAIRING] Socket was not ready. Waiting for reconnection.'
              );
            } else if (!res.headersSent && !res.destroyed) {
              res.status(503).json({
                error: 'Could not generate pairing code. Please retry.'
              });
            }
          }
        }

        if (connection === 'connecting') {
          console.log(`[SOCKET] #${currentNumber} connecting...`);
        }

        if (connection === 'open') {
          console.log(`[SUCCESS] SOCKET #${currentNumber} OPEN`);
          console.log('[WHATSAPP USER]', client.user?.id);

          // Make sure the final credentials are saved.
          await saveQueue;
          await saveCreds();

          if (!sessionDelivered) {
            await deliverSession(client, saveCreds);
          }
        }

        if (connection === 'close') {
          if (socketClosed || finished) return;

          socketClosed = true;

          const code =
            lastDisconnect?.error?.output?.statusCode ||
            lastDisconnect?.error?.statusCode;

          const message =
            lastDisconnect?.error?.message || 'Unknown disconnect';

          console.error('[SOCKET CLOSED]', {
            socket: currentNumber,
            code,
            message
          });

          // Wait for credential writes before loading the next socket.
          await saveQueue;

          if (code === 401) {
            console.error('[AUTH] Logged out. New pairing required.');

            finished = true;
            removeFile(sessionPath);

            if (!res.headersSent && !res.destroyed) {
              res.status(401).json({
                error: 'WhatsApp logged out. Please pair again.'
              });
            }

            return;
          }

          if (code === 440) {
            console.error('[AUTH] Session replaced by another connection.');
          }

          if (code === 515) {
            console.log(
              '[RECONNECT] 515 restart required. Reusing saved credentials.'
            );
          }

          // Never remove sessionPath for 515, 428, or temporary errors.
          scheduleRestart(`Connection closed with ${code || 'unknown'}`);
        }
      }

    } catch (error) {
      console.error(`[SOCKET #${currentNumber} ERROR]`, error);

      // Keep auth files intact. They may contain pairing credentials.
      if (!res.headersSent && !res.destroyed && currentNumber === 1) {
        res.status(503).json({
          error: 'WhatsApp connection could not be started.',
          details: error.message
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
