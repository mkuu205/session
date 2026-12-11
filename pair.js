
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
  makeCacheableSignalKeyStore,
  jidNormalizedUser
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

  // Serialize credential writes to prevent file conflicts.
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

  // Send a message and log the actual result returned by Baileys.
  async function sendLoggedMessage(client, recipient, label, content, options = {}) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        console.log(`[MESSAGE] ${label}: attempt ${attempt}`);
        console.log(`[MESSAGE] Recipient: ${recipient}`);

        const result = await client.sendMessage(
          recipient,
          content,
          options
        );

        const messageId = result?.key?.id;

        if (!messageId) {
          throw new Error('sendMessage returned without a message ID.');
        }

        console.log(`[MESSAGE SENT] ${label}`, {
          messageId,
          remoteJid: result.key.remoteJid,
          fromMe: result.key.fromMe
        });

        return result;

      } catch (error) {
        console.error(`[MESSAGE ERROR] ${label}`, {
          attempt,
          message: error.message,
          stack: error.stack
        });

        if (attempt === 3) {
          throw error;
        }

        await delay(3000);
      }
    }

    throw new Error(`${label} failed after all attempts.`);
  }

  async function deliverSession(client, saveCreds) {
    if (finished || sessionDelivered || sessionDeliveryStarted) return;

    sessionDeliveryStarted = true;

    try {
      console.log('[SESSION] Preparing session...');

      // Flush pending writes and persist the latest credentials.
      await saveQueue;
      await queueCredentialSave(saveCreds);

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

      // Normalize the device-specific JID before sending to self.
      const rawRecipient = client.user?.id;

      if (!rawRecipient) {
        throw new Error('WhatsApp user ID is unavailable.');
      }

      const recipient = jidNormalizedUser(rawRecipient);

      if (!recipient) {
        throw new Error('Could not normalize WhatsApp recipient JID.');
      }

      console.log('[WHATSAPP IDENTITY]', {
        rawId: rawRecipient,
        normalizedRecipient: recipient,
        lid: client.user?.lid || null
      });

      // Send the session ID first.
      const sessionMessage = await sendLoggedMessage(
        client,
        recipient,
        'SESSION ID',
        { text: shortSession }
      );

      // Send the instructions as a separate message.
      await sendLoggedMessage(
        client,
        recipient,
        'SESSION INSTRUCTIONS',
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

      console.log('[SESSION SEND COMPLETE]', {
        sessionId: shortSession,
        recipient,
        sessionMessageId: sessionMessage.key.id,
        note: 'Baileys returned message IDs. This does not independently confirm delivery to the phone.'
      });

      // Allow time for outgoing messages to be processed.
      await delay(5000);

      try {
        client.ws.close();
      } catch (error) {
        console.log('[SOCKET CLOSE]', error.message);
      }

      await saveQueue;
      await delay(1000);

      removeFile(sessionPath);

    } catch (error) {
      console.error('[SESSION DELIVERY ERROR]', {
        message: error.message,
        stack: error.stack
      });

      sessionDeliveryStarted = false;

      if (!finished) {
        console.log('[SESSION] Delivery did not complete. Auth files preserved.');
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
    }, 3000);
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

      client.ev.on('creds.update', () => {
        void queueCredentialSave(saveCreds);
      });

      client.ev.on('connection.update', update => {
        handleConnectionUpdate(update).catch(error => {
          console.error('[CONNECTION EVENT ERROR]', {
            socket: currentNumber,
            message: error.message,
            stack: error.stack
          });
        });
      });

      async function handleConnectionUpdate(update) {
        if (finished || activeSocket !== client) return;

        const { connection, qr, lastDisconnect } = update;

        console.log('[CONNECTION UPDATE]', {
          socket: currentNumber,
          connection,
          qrReceived: Boolean(qr)
        });

        // Request the pairing code only after the QR event.
        if (
          qr &&
          !state.creds.registered &&
          !pairingCodeSent &&
          !pairingRequestStarted
        ) {
          pairingRequestStarted = true;

          try {
            console.log('[PAIRING] QR received. Requesting code...');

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
              statusCode: error.output?.statusCode,
              stack: error.stack
            });

            pairingRequestStarted = false;

            if (error.output?.statusCode === 428) {
              console.log('[PAIRING] Socket not ready. Waiting for reconnection.');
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

          console.log('[WHATSAPP USER]', {
            id: client.user?.id,
            lid: client.user?.lid || null
          });

          await queueCredentialSave(saveCreds);

          if (saveError) {
            throw saveError;
          }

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
            console.log('[RECONNECT] 515 restart required. Reusing saved credentials.');
          }

          scheduleRestart(`Connection closed with ${code || 'unknown'}`);
        }
      }

    } catch (error) {
      console.error(`[SOCKET #${currentNumber} ERROR]`, {
        message: error.message,
        stack: error.stack
      });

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
